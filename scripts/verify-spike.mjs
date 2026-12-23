#!/usr/bin/env node
/**
 * Phase 0 verification spike for Orca Insighter (MVP: Codex / Pi / Agy).
 * Zero external dependencies; streams JSONL files line-by-line so large
 * Codex rollout files (~50 MB) stay well under memory limits.
 * Never prints raw conversation prose.
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';

const HOME = os.homedir();
const HISTORY_DAYS = 14;
const CUTOFF_MS = Date.now() - HISTORY_DAYS * 86_400_000;
const SUMMARY_ONLY = process.argv.includes('--summary');

const ROOTS = {
  codex: path.join(HOME, '.codex', 'sessions'),
  pi: path.join(HOME, '.pi', 'agent', 'sessions'),
  agyOrca: path.join(HOME, 'Library', 'Application Support', 'orca', 'agy-sessions'),
  agyGemini: path.join(HOME, '.gemini', 'antigravity', 'brain'),
};

function orcaJson(args) {
  const t0 = performance.now();
  try {
    const raw = execFileSync('orca', [...args, '--json'], {
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
      timeout: 20_000,
    });
    return { ok: true, ms: round1(performance.now() - t0), data: JSON.parse(raw) };
  } catch (err) {
    let parsed = null;
    try {
      if (err.stdout) parsed = JSON.parse(String(err.stdout));
    } catch {
      // ignore non-JSON stdout
    }
    return {
      ok: false,
      ms: round1(performance.now() - t0),
      code: parsed?.error?.code ?? err.code ?? 'error',
      message: parsed?.error?.message ?? String(err.message).slice(0, 160),
    };
  }
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function memMb() {
  const m = process.memoryUsage();
  return { rss: round1(m.rss / 1_048_576), heapUsed: round1(m.heapUsed / 1_048_576) };
}

function walkFiles(dir, matchFn, maxDepth = 10) {
  const all = [];
  function walk(cur, depth) {
    if (depth > maxDepth) return;
    let ents;
    try {
      ents = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of ents) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && matchFn(full, ent.name)) {
        try {
          const st = fs.statSync(full);
          all.push({ path: full, size: st.size, mtimeMs: st.mtimeMs });
        } catch {
          // skip disappearing files
        }
      }
    }
  }
  walk(dir, 0);
  return all;
}

async function forEachJsonlLine(filePath, onLine) {
  const stream = fs.createReadStream(filePath, { encoding: 'utf8', highWaterMark: 64 * 1024 });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let lineNo = 0;
  let parseErrors = 0;
  try {
    for await (const line of rl) {
      if (!line) continue;
      lineNo++;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        parseErrors++;
        continue;
      }
      onLine(obj, lineNo);
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return { lineNo, parseErrors };
}

function parseOrcaTs(value) {
  if (!value) return null;
  if (typeof value === 'number') return value > 1e12 ? value : value * 1000;
  const normalized = typeof value === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)
    ? value.replace(' ', 'T') + 'Z'
    : value;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

// ---------- G1: CLI pagination & latency ----------
function runG1() {
  const runPages = [];
  let runCursor = null;
  const allRuns = [];
  for (let i = 0; i < 5; i++) {
    const args = ['orchestration', 'run-list', '--full'];
    if (runCursor) args.push('--cursor', runCursor);
    const res = orcaJson(args);
    runPages.push({ page: i + 1, ok: res.ok, ms: res.ms, count: res.data?.result?.runs?.length ?? 0 });
    if (!res.ok) break;
    const runs = res.data?.result?.runs ?? [];
    allRuns.push(...runs);
    runCursor = res.data?.result?.nextCursor ?? null;
    if (!runCursor || runs.length === 0) break;
  }

  const workerPages = [];
  let workerCursor = null;
  const allWorkers = [];
  let reportedTotal = null;
  for (let i = 0; i < 20; i++) {
    const args = ['orchestration', 'worker-list', '--full'];
    if (workerCursor) args.push('--cursor', workerCursor);
    const res = orcaJson(args);
    const pageInfo = res.data?.result?.page ?? null;
    const workers = res.data?.result?.workers ?? [];
    if (reportedTotal === null && pageInfo?.total != null) reportedTotal = pageInfo.total;
    workerPages.push({
      page: i + 1,
      ok: res.ok,
      ms: res.ms,
      count: workers.length,
      hasMore: Boolean(pageInfo?.hasMore),
    });
    if (!res.ok) break;
    allWorkers.push(...workers);
    workerCursor = pageInfo?.hasMore ? pageInfo.nextCursor : null;
    if (!workerCursor) break;
  }

  const wTimes = workerPages.map((p) => p.ms);
  const sampleRun = allRuns.find((r) => r.id === 'run_0c36e5c6939d') ?? allRuns[0] ?? null;
  const runShow = sampleRun ? orcaJson(['orchestration', 'run-show', '--id', sampleRun.id, '--full']) : null;
  const taskList = sampleRun ? orcaJson(['orchestration', 'task-list', '--run', sampleRun.id, '--full']) : null;
  const gates = sampleRun ? orcaJson(['orchestration', 'gate-list', '--run', sampleRun.id, '--full']) : null;
  const sampleWorker = allWorkers.find((w) => w.dispatchId) ?? null;
  const workerShow = sampleWorker ? orcaJson(['orchestration', 'worker-show', '--dispatch', sampleWorker.dispatchId]) : null;
  const dispatchShow = sampleWorker?.taskId ? orcaJson(['orchestration', 'dispatch-show', '--task', sampleWorker.taskId]) : null;
  const briefProbe = sampleWorker ? orcaJson(['orchestration', 'brief', '--dispatch', sampleWorker.dispatchId]) : null;

  return {
    data: { allRuns, allWorkers, sampleRun, sampleTaskList: taskList?.data?.result ?? null },
    summary: {
      runList: { pages: runPages.length, totalFetched: allRuns.length, avgMs: round1(runPages.reduce((a, b) => a + b.ms, 0) / Math.max(1, runPages.length)) },
      workerList: {
        pages: workerPages.length,
        reportedTotal,
        totalFetched: allWorkers.length,
        avgMs: round1(wTimes.reduce((a, b) => a + b, 0) / Math.max(1, wTimes.length)),
        maxMs: round1(Math.max(0, ...wTimes)),
        allUnder1s: wTimes.every((t) => t < 1000),
      },
      runShow: runShow ? { ok: runShow.ok, ms: runShow.ms, code: runShow.code } : null,
      taskList: taskList ? { ok: taskList.ok, ms: taskList.ms, count: taskList.data?.result?.tasks?.length ?? 0 } : null,
      workerShow: workerShow ? { ok: workerShow.ok, ms: workerShow.ms } : null,
      dispatchShow: dispatchShow ? { ok: dispatchShow.ok, ms: dispatchShow.ms } : null,
      gateList: gates ? { ok: gates.ok, ms: gates.ms, count: gates.data?.result?.gates?.length ?? 0 } : null,
      briefExternalProbe: briefProbe ? { ok: briefProbe.ok, code: briefProbe.code, ms: briefProbe.ms } : null,
    },
  };
}

// ---------- G2: Orchestration tree reconstruction ----------
function runG2(allRuns, allWorkers) {
  const targetIds = ['run_0c36e5c6939d', 'run_0bcfc63113c3', 'run_1afde158cf5e'];
  const picked = targetIds.filter((id) => allRuns.some((r) => r.id === id));
  if (picked.length < 2) {
    for (const r of allRuns) {
      if (!picked.includes(r.id)) picked.push(r.id);
      if (picked.length >= 3) break;
    }
  }

  const runReports = [];
  const allDispatchesSample = [];

  for (const runId of picked) {
    const tl = orcaJson(['orchestration', 'task-list', '--run', runId, '--full']);
    const tasks = tl.data?.result?.tasks ?? [];
    let parentNonEmpty = 0;
    let depsNonEmpty = 0;
    let specHasMeta = 0;
    let assigneeCount = 0;
    let creatorCount = 0;
    let followUpCount = 0;
    let retryCount = 0;
    let creatorMatchesAssignee = 0;

    const assigneeSet = new Set();
    const dispatchRows = [];

    for (const t of tasks) {
      if (t.parent_id) parentNonEmpty++;
      let parsedDeps = [];
      if (Array.isArray(t.deps)) parsedDeps = t.deps;
      else if (typeof t.deps === 'string' && t.deps.trim()) {
        try {
          const d = JSON.parse(t.deps);
          if (Array.isArray(d)) parsedDeps = d;
        } catch {
          parsedDeps = [];
        }
      }
      if (parsedDeps.length > 0) depsNonEmpty++;
      if (typeof t.spec === 'string' && t.spec.includes('<!-- meta:')) specHasMeta++;

      const ds = orcaJson(['orchestration', 'dispatch-show', '--task', t.id]);
      const d = ds.data?.result?.dispatch ?? null;
      if (d) {
        if (d.assignee_orca_session_id) {
          assigneeCount++;
          assigneeSet.add(d.assignee_orca_session_id);
        }
        if (d.creator_orca_session_id) creatorCount++;
        if (d.follow_up_of_dispatch_id) followUpCount++;
        if (d.retry_of_dispatch_id) retryCount++;
        dispatchRows.push(d);
        allDispatchesSample.push(d);
      }
    }

    for (const d of dispatchRows) {
      if (d.creator_orca_session_id && assigneeSet.has(d.creator_orca_session_id)) {
        creatorMatchesAssignee++;
      }
    }

    const workersForRun = allWorkers.filter((w) => w.runId === runId);
    const workerShowFollowUps = [];
    for (const w of workersForRun.slice(0, 10)) {
      const ws = orcaJson(['orchestration', 'worker-show', '--dispatch', w.dispatchId]);
      if (ws.data?.result?.followUpOf || ws.data?.result?.follow_up_of_dispatch_id) {
        workerShowFollowUps.push(w.dispatchId);
      }
    }

    runReports.push({
      runId,
      taskCount: tasks.length,
      workerCountInRun: workersForRun.length,
      parentNonEmpty,
      depsNonEmpty,
      specHasMeta,
      dispatchesFound: dispatchRows.length,
      assigneeOrcaSessionNonEmpty: assigneeCount,
      creatorOrcaSessionNonEmpty: creatorCount,
      creatorMatchesSiblingAssignee: creatorMatchesAssignee,
      followUpNonEmpty: followUpCount,
      retryNonEmpty: retryCount,
      workerShowFollowUpsInSample10: workerShowFollowUps.length,
      providerCounts: countBy(workersForRun, (w) => w.projection?.provider?.id ?? 'unknown'),
    });
  }

  return {
    allDispatchesSample,
    sampleRunReport: runReports[0] ?? null,
    summary: {
      runsInspected: runReports,
      globalWorkerProviders: countBy(allWorkers, (w) => w.projection?.provider?.id ?? 'unknown'),
      globalHandleKinds: countBy(allWorkers, (w) => {
        const h = w.agentTerminalHandle;
        if (!h) return 'null';
        if (h.startsWith('structworker_')) return 'structworker';
        return 'terminal_handle';
      }),
      projectionHasWorkspace: allWorkers.filter((w) => Boolean(w.projection?.workspace?.id)).length,
      projectionHasParent: allWorkers.filter((w) => Boolean(w.projection?.parent)).length,
      projectionHasProvider: allWorkers.filter((w) => Boolean(w.projection?.provider?.id)).length,
    },
  };
}

function countBy(items, keyFn) {
  const out = {};
  for (const item of items) {
    const k = keyFn(item);
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

// ---------- G5: Streaming 3-provider schema & numerical verification ----------
async function parseCodexFile(filePath, stats) {
  let prevTotal = null;
  let naiveSum = { input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0, total: 0 };
  let dedupSum = { input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0, total: 0 };
  let events = 0;
  let dupEvents = 0;
  let inputInclEqViolations = 0;
  let totalEqViolations = 0;
  let sessionMeta = null;
  const models = new Set();

  const res = await forEachJsonlLine(filePath, (o) => {
    if (o.type === 'session_meta' && o.payload) {
      sessionMeta = {
        id: o.payload.id ?? o.payload.session_id ?? null,
        cwd: o.payload.cwd ?? null,
        forkedFromId: o.payload.forked_from_id ?? null,
        source: typeof o.payload.source === 'string' ? o.payload.source : (o.payload.source ? Object.keys(o.payload.source)[0] : null),
        contextWindow: o.payload.context_window ?? null,
        timestampMs: parseOrcaTs(o.payload.timestamp ?? o.timestamp),
      };
      if (sessionMeta.forkedFromId) stats.forkedSessions++;
      if (sessionMeta.source) stats.sources[sessionMeta.source] = (stats.sources[sessionMeta.source] ?? 0) + 1;
      if (sessionMeta.contextWindow) stats.hasContextWindow++;
    } else if (o.type === 'turn_context' && o.payload?.model) {
      models.add(o.payload.model);
    } else if (o.type === 'event_msg' && o.payload?.type === 'token_count' && o.payload.info) {
      const info = o.payload.info;
      const incR = String(info.last_usage_includes_reasoning);
      stats.includesReasoningValues[incR] = (stats.includesReasoningValues[incR] ?? 0) + 1;
      if (info.model_context_window) stats.eventsWithCtxWin++;
      const last = info.last_token_usage;
      const tot = info.total_token_usage;
      if (!last || !tot) return;
      events++;
      naiveSum.input += last.input_tokens ?? 0;
      naiveSum.cached += last.cached_input_tokens ?? 0;
      naiveSum.cacheWrite += last.cache_write_input_tokens ?? 0;
      naiveSum.output += last.output_tokens ?? 0;
      naiveSum.reasoning += last.reasoning_output_tokens ?? 0;
      naiveSum.total += last.total_tokens ?? 0;

      if ((last.cached_input_tokens ?? 0) > (last.input_tokens ?? 0)) inputInclEqViolations++;
      const expectedLastTotal = (last.input_tokens ?? 0) + (last.output_tokens ?? 0);
      if (last.total_tokens != null && last.total_tokens !== expectedLastTotal) totalEqViolations++;

      if (prevTotal && tot.total_tokens === prevTotal.total_tokens && tot.input_tokens === prevTotal.input_tokens) {
        dupEvents++;
      } else {
        const dIn = (tot.input_tokens ?? 0) - (prevTotal?.input_tokens ?? 0);
        const dCached = (tot.cached_input_tokens ?? 0) - (prevTotal?.cached_input_tokens ?? 0);
        const dWrite = (tot.cache_write_input_tokens ?? 0) - (prevTotal?.cache_write_input_tokens ?? 0);
        const dOut = (tot.output_tokens ?? 0) - (prevTotal?.output_tokens ?? 0);
        const dReas = (tot.reasoning_output_tokens ?? 0) - (prevTotal?.reasoning_output_tokens ?? 0);
        const dTot = (tot.total_tokens ?? 0) - (prevTotal?.total_tokens ?? 0);
        dedupSum.input += dIn;
        dedupSum.cached += dCached;
        dedupSum.cacheWrite += dWrite;
        dedupSum.output += dOut;
        dedupSum.reasoning += dReas;
        dedupSum.total += dTot;
        prevTotal = tot;
      }
    }
  });

  stats.files++;
  stats.parseErrors += res.parseErrors;
  stats.tokenCountEvents += events;
  stats.dupTokenCountEvents += dupEvents;
  stats.inputInclEqViolations += inputInclEqViolations;
  stats.totalEqViolations += totalEqViolations;
  if (prevTotal) {
    if (naiveSum.total !== prevTotal.total_tokens) stats.filesWithNaiveMismatch++;
    if (dedupSum.total !== prevTotal.total_tokens) stats.filesWithDedupMismatch++;
    stats.naiveTotalTokens += naiveSum.total;
    stats.dedupTotalTokens += dedupSum.total;
    stats.reportedFinalTotalTokens += prevTotal.total_tokens;
    stats.sumInputTokens += dedupSum.input;
    stats.sumCachedTokens += dedupSum.cached;
    stats.sumOutputTokens += dedupSum.output;
  }

  return sessionMeta
    ? {
        provider: 'codex',
        sessionId: sessionMeta.id,
        cwd: sessionMeta.cwd,
        startedAt: sessionMeta.timestampMs,
        models: [...models],
        events,
        totalTokens: prevTotal?.total_tokens ?? 0,
      }
    : null;
}

async function parsePiFile(filePath, stats) {
  let header = null;
  let assistantMsgs = 0;
  let hasCost = 0;
  let costFromProviderTrue = 0;
  let hasDuration = 0;
  let withCacheRead = 0;
  let withCacheWrite = 0;
  let eqExcludesCache = 0; // input + output + cacheRead + cacheWrite === totalTokens
  let eqIncludesCache = 0; // input + output === totalTokens
  let eqOther = 0;
  let eqOtherSamples = [];
  let sumTotalTokens = 0;
  let sumCostUsd = 0;
  const models = new Set();

  const res = await forEachJsonlLine(filePath, (o) => {
    if (o.type === 'session') {
      header = {
        id: o.id ?? null,
        cwd: o.cwd ?? null,
        parentSession: o.parentSession ?? null,
        timestampMs: parseOrcaTs(o.timestamp),
      };
      if (o.parentSession) stats.parentSessionCount++;
    } else if (o.type === 'message' && o.message?.role === 'assistant' && o.message.usage) {
      assistantMsgs++;
      const u = o.message.usage;
      if (o.message.model || o.message.responseModel) models.add(o.message.model || o.message.responseModel);
      if (o.message.durationMs != null) hasDuration++;
      if (u.cost && typeof u.cost === 'object') {
        hasCost++;
        if (u.cost.totalFromProvider === true) costFromProviderTrue++;
        if (typeof u.cost.total === 'number') sumCostUsd += u.cost.total;
      }
      const inp = u.input ?? 0;
      const out = u.output ?? 0;
      const cr = u.cacheRead ?? 0;
      const cw = u.cacheWrite ?? 0;
      const reas = u.reasoning ?? 0;
      const tot = u.totalTokens ?? 0;
      sumTotalTokens += tot;
      if (cr > 0) withCacheRead++;
      if (cw > 0) withCacheWrite++;
      if (cr > 0 || cw > 0) {
        if (inp + out + cr + cw === tot) eqExcludesCache++;
        else if (inp + out === tot) eqIncludesCache++;
        else {
          eqOther++;
          if (eqOtherSamples.length < 2) {
            eqOtherSamples.push({ inp, out, cr, cw, reas, tot });
          }
        }
      }
    }
  });

  stats.files++;
  stats.parseErrors += res.parseErrors;
  stats.assistantMsgs += assistantMsgs;
  stats.hasCost += hasCost;
  stats.costFromProviderTrue += costFromProviderTrue;
  stats.hasDuration += hasDuration;
  stats.withCacheRead += withCacheRead;
  stats.withCacheWrite += withCacheWrite;
  stats.eqExcludesCache += eqExcludesCache;
  stats.eqIncludesCache += eqIncludesCache;
  stats.eqOther += eqOther;
  if (stats.eqOtherSamples.length < 3 && eqOtherSamples.length > 0) {
    stats.eqOtherSamples.push(...eqOtherSamples.slice(0, 3 - stats.eqOtherSamples.length));
  }
  stats.sumTotalTokens += sumTotalTokens;
  stats.sumCostUsd += sumCostUsd;

  return header
    ? {
        provider: 'pi',
        sessionId: header.id,
        cwd: header.cwd,
        startedAt: header.timestampMs,
        models: [...models],
        events: assistantMsgs,
        totalTokens: sumTotalTokens,
      }
    : null;
}

async function parseAgyFile(filePath, sourceLabel, stats) {
  let plannerSteps = 0;
  let cacheGtInput = 0;
  let withCacheRead = 0;
  let invokeSubagentCalls = 0;
  let firstTs = null;
  let lastTs = null;
  let sumInput = 0;
  let sumCacheRead = 0;
  let sumOutput = 0;
  const models = new Set();
  const sampleToolArgKeys = new Set();
  const convMatch = filePath.match(/brain\/([^/]+)\//);
  const agyHashMatch = filePath.match(/agy-sessions\/([^/]+)\//);

  const res = await forEachJsonlLine(filePath, (o) => {
    const ts = parseOrcaTs(o.created_at);
    if (ts != null) {
      if (firstTs === null || ts < firstTs) firstTs = ts;
      if (lastTs === null || ts > lastTs) lastTs = ts;
    }
    if (o.type === 'PLANNER_RESPONSE') {
      plannerSteps++;
      if (o.model) models.add(o.model);
      const inp = o.input_tokens ?? 0;
      const cr = o.cache_read_tokens ?? 0;
      const out = o.output_tokens ?? 0;
      sumInput += inp;
      sumCacheRead += cr;
      sumOutput += out;
      if (cr > 0) {
        withCacheRead++;
        if (cr > inp) cacheGtInput++;
      }
      if (Array.isArray(o.tool_calls)) {
        for (const tc of o.tool_calls) {
          if (tc?.name === 'invoke_subagent') {
            invokeSubagentCalls++;
            const args = tc.arguments ?? tc.args ?? tc.parameters;
            if (args && typeof args === 'object') {
              for (const k of Object.keys(args)) sampleToolArgKeys.add(k);
            }
          }
        }
      }
    }
  });

  stats.files++;
  stats.bySource[sourceLabel] = (stats.bySource[sourceLabel] ?? 0) + 1;
  stats.parseErrors += res.parseErrors;
  stats.plannerSteps += plannerSteps;
  stats.withCacheRead += withCacheRead;
  stats.cacheGtInput += cacheGtInput;
  stats.invokeSubagentCalls += invokeSubagentCalls;
  for (const k of sampleToolArgKeys) stats.invokeSubagentArgKeys.add(k);
  stats.sumInput += sumInput;
  stats.sumCacheRead += sumCacheRead;
  stats.sumOutput += sumOutput;

  return {
    provider: 'agy',
    sessionId: convMatch?.[1] ?? path.basename(filePath),
    agyHash: agyHashMatch?.[1] ?? null,
    cwd: null,
    startedAt: firstTs,
    endedAt: lastTs,
    models: [...models],
    events: plannerSteps,
    totalTokens: sumInput + sumOutput,
  };
}

function inspectAgySummariesDb(sampleOrcaSessionIds) {
  const dirs = [];
  try {
    for (const ent of fs.readdirSync(ROOTS.agyOrca, { withFileTypes: true })) {
      if (ent.isDirectory()) dirs.push(ent.name);
    }
  } catch {
    return { ok: false, reason: 'missing_dir' };
  }
  const dbDir = dirs.find((d) => fs.existsSync(path.join(ROOTS.agyOrca, d, 'conversation_summaries.db')));
  if (!dbDir) return { ok: false, reason: 'no_db_found', dirCount: dirs.length };

  const dbPath = path.join(ROOTS.agyOrca, dbDir, 'conversation_summaries.db');
  let tables = [];
  let rowSamples = {};
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='table'").all();
    for (const t of tables.slice(0, 5)) {
      const cnt = db.prepare(`SELECT COUNT(*) AS c FROM "${t.name}"`).get();
      const row = db.prepare(`SELECT * FROM "${t.name}" LIMIT 1`).get();
      rowSamples[t.name] = { count: cnt?.c ?? 0, columns: row ? Object.keys(row) : [] };
    }
    db.close();
  } catch (err) {
    return { ok: false, reason: String(err.message) };
  }

  // Check whether directory hash matches md5/sha256 prefix of any assignee_orca_session_id
  const dirSet = new Set(dirs);
  let hashMatch = null;
  for (const sid of sampleOrcaSessionIds) {
    const md5 = crypto.createHash('md5').update(sid).digest('hex');
    const sha256 = crypto.createHash('sha256').update(sid).digest('hex');
    if (dirSet.has(sid)) hashMatch = 'raw_session_id';
    else if (dirSet.has(md5)) hashMatch = 'md5';
    else if (dirSet.has(sha256.slice(0, 32))) hashMatch = 'sha256_32';
    else if (dirSet.has(sha256)) hashMatch = 'sha256';
    if (hashMatch) break;
  }

  return {
    ok: true,
    dirCount: dirs.length,
    sampleDirNameShape: dbDir.length === 32 && /^[0-9a-f]+$/.test(dbDir) ? 'hex32' : `len_${dbDir.length}`,
    tables: tables.map((t) => t.name),
    rowSamples,
    dirHashMatchesOrcaSessionId: hashMatch ?? 'no_match_in_sample',
  };
}

// ---------- Main ----------
async function main() {
  const startMem = memMb();
  const g1 = runG1();
  const g2 = runG2(g1.data.allRuns, g1.data.allWorkers);

  const sampleOrcaSessionIds = g2.allDispatchesSample
    .map((d) => d.assignee_orca_session_id)
    .filter(Boolean);

  // Discover files (strictly matching transcript.jsonl for Agy)
  const codexAll = walkFiles(ROOTS.codex, (_, n) => n.endsWith('.jsonl'));
  const piAll = walkFiles(ROOTS.pi, (_, n) => n.endsWith('.jsonl'));
  const agyOrcaAll = walkFiles(ROOTS.agyOrca, (_, n) => n === 'transcript.jsonl');
  const agyGemAll = walkFiles(ROOTS.agyGemini, (_, n) => n === 'transcript.jsonl');

  const codex14 = codexAll.filter((f) => f.mtimeMs >= CUTOFF_MS);
  const pi14 = piAll.filter((f) => f.mtimeMs >= CUTOFF_MS);
  const agyOrca14 = agyOrcaAll.filter((f) => f.mtimeMs >= CUTOFF_MS);
  const agyGem14 = agyGemAll.filter((f) => f.mtimeMs >= CUTOFF_MS);

  const codexStats = {
    files: 0, parseErrors: 0, forkedSessions: 0, sources: {}, hasContextWindow: 0,
    eventsWithCtxWin: 0, includesReasoningValues: {}, tokenCountEvents: 0, dupTokenCountEvents: 0,
    inputInclEqViolations: 0, totalEqViolations: 0, filesWithNaiveMismatch: 0, filesWithDedupMismatch: 0,
    naiveTotalTokens: 0, dedupTotalTokens: 0, reportedFinalTotalTokens: 0,
    sumInputTokens: 0, sumCachedTokens: 0, sumOutputTokens: 0,
  };
  const piStats = {
    files: 0, parseErrors: 0, parentSessionCount: 0, assistantMsgs: 0,
    hasCost: 0, costFromProviderTrue: 0, hasDuration: 0,
    withCacheRead: 0, withCacheWrite: 0, eqExcludesCache: 0, eqIncludesCache: 0, eqOther: 0, eqOtherSamples: [],
    sumTotalTokens: 0, sumCostUsd: 0,
  };
  const agyStats = {
    files: 0, bySource: {}, parseErrors: 0, plannerSteps: 0,
    withCacheRead: 0, cacheGtInput: 0, invokeSubagentCalls: 0, invokeSubagentArgKeys: new Set(),
    sumInput: 0, sumCacheRead: 0, sumOutput: 0,
  };

  // G6 cold streaming scan
  const coldStart = performance.now();
  let peakRssMb = process.memoryUsage().rss / 1_048_576;
  let peakHeapMb = process.memoryUsage().heapUsed / 1_048_576;
  const samplePeak = () => {
    const m = process.memoryUsage();
    peakRssMb = Math.max(peakRssMb, m.rss / 1_048_576);
    peakHeapMb = Math.max(peakHeapMb, m.heapUsed / 1_048_576);
  };

  const parsedSessions = [];
  let bytesScanned = 0;

  for (const f of codex14) {
    const s = await parseCodexFile(f.path, codexStats);
    if (s) parsedSessions.push({ ...s, mtimeMs: f.mtimeMs, size: f.size });
    bytesScanned += f.size;
    samplePeak();
  }
  for (const f of pi14) {
    const s = await parsePiFile(f.path, piStats);
    if (s) parsedSessions.push({ ...s, mtimeMs: f.mtimeMs, size: f.size });
    bytesScanned += f.size;
    samplePeak();
  }
  for (const f of agyOrca14) {
    const s = await parseAgyFile(f.path, 'orca', agyStats);
    if (s) parsedSessions.push({ ...s, mtimeMs: f.mtimeMs, size: f.size });
    bytesScanned += f.size;
    samplePeak();
  }
  for (const f of agyGem14) {
    const s = await parseAgyFile(f.path, 'gemini', agyStats);
    if (s) parsedSessions.push({ ...s, mtimeMs: f.mtimeMs, size: f.size });
    bytesScanned += f.size;
    samplePeak();
  }
  const coldMs = round1(performance.now() - coldStart);
  const afterColdMem = memMb();

  // G6 simulated warm incremental scan (mtime + size cache hit -> 0 files reopened)
  const warmFiles = [...codex14, ...pi14, ...agyOrca14, ...agyGem14];
  const cacheIndex = new Map(warmFiles.map((f) => [f.path, `${f.mtimeMs}:${f.size}`]));
  const warmStart = performance.now();
  let cacheHits = 0;
  for (const f of warmFiles) {
    const st = fs.statSync(f.path);
    if (cacheIndex.get(f.path) === `${st.mtimeMs}:${st.size}`) cacheHits++;
  }
  const warmMs = round1(performance.now() - warmStart);

  // Representative IPC payload sizes (bytes)
  const overviewDtoBytes = Buffer.byteLength(
    JSON.stringify({
      kpis: { tokens: 1234567, costUsd: 12.34, wallMs: 3600000, activeMs: 1800000, waitMs: 1800000 },
      byAgent: [{ agent: 'codex', tokens: 500000 }, { agent: 'pi', tokens: 400000 }, { agent: 'agy', tokens: 334567 }],
      byModel: Array.from({ length: 20 }, (_, i) => ({ model: `model-${i}`, tokens: 10000 * i })),
      byWorktree: Array.from({ length: 20 }, (_, i) => ({ worktree: `/workspace/wt-${i}`, tokens: 10000 * i })),
      bySession: parsedSessions.slice(0, 50),
    })
  );
  const treeDtoBytes = Buffer.byteLength(
    JSON.stringify({
      run: g1.data.sampleRun,
      tasks: (g1.data.sampleTaskList?.tasks ?? []).map((t) => ({
        id: t.id, parentId: t.parent_id, title: t.task_title, status: t.status, deps: t.deps, createdAt: t.created_at, completedAt: t.completed_at,
      })),
      dispatches: g1.data.allWorkers.slice(0, 100).map((w) => ({
        dispatchId: w.dispatchId, taskId: w.taskId, provider: w.projection?.provider?.id, state: w.workerState, confidence: 'inferred',
      })),
    })
  );
  const requestsPage50Bytes = Buffer.byteLength(
    JSON.stringify({
      items: Array.from({ length: 50 }, (_, i) => ({
        requestId: `req_${i}`, provider: 'codex', sessionId: `sess_${i}`, timestamp: Date.now() - i * 1000,
        model: 'auto/gpt-6.3-astra', inputTokens: 12000, outputTokens: 450, cacheReadTokens: 9000,
        cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0.0234, costKind: 'estimated',
        durationMs: 3200, durationKind: 'reported', contextUsed: 21000, summary: 'tool:read_file',
      })),
      nextCursor: 'cursor_token_example_50',
    })
  );

  // G3 historical matching check:
  // 1) exact via Agy dir sha256_32(assignee_orca_session_id) or direct sessionId match
  // 2) inferred via workspace + time window overlap (falling back across all 3 providers when projection.provider is unknown)
  const sessionsByProvider = { codex: [], pi: [], agy: [] };
  const agyHashSet = new Set();
  for (const s of parsedSessions) {
    if (sessionsByProvider[s.provider]) sessionsByProvider[s.provider].push(s);
    if (s.provider === 'agy' && s.agyHash) agyHashSet.add(s.agyHash);
  }
  const g3 = {
    totalWorkersInspected: g1.data.allWorkers.length,
    directAssigneeMatch: 0,
    agySha256Match: 0,
    heuristicMatch: 0,
    unlinked: 0,
    byProvider: {},
  };
  const sessionIdSet = new Set(parsedSessions.map((s) => s.sessionId).filter(Boolean));
  const dispatchByTask = new Map(g2.allDispatchesSample.map((d) => [d.task_id, d]));

  for (const w of g1.data.allWorkers) {
    const rawProv = w.projection?.provider?.id ?? 'unknown';
    const prov = rawProv === 'antigravity' ? 'agy' : rawProv;
    const d = dispatchByTask.get(w.taskId);
    const wsRaw = w.projection?.workspace?.id ?? '';
    const wsPath = wsRaw.includes('::') ? wsRaw.split('::').pop() : wsRaw;
    const createdMs = parseOrcaTs(d?.dispatched_at ?? d?.created_at ?? w.projection?.liveness?.observedAt);
    const endedMs = parseOrcaTs(d?.completed_at) ?? (createdMs ? createdMs + 3_600_000 : null);
    const assigneeHash32 = d?.assignee_orca_session_id
      ? crypto.createHash('sha256').update(d.assignee_orca_session_id).digest('hex').slice(0, 32)
      : null;

    let kind = 'unlinked';
    if (d?.assignee_orca_session_id && sessionIdSet.has(d.assignee_orca_session_id)) {
      kind = 'exact';
      g3.directAssigneeMatch++;
    } else if (assigneeHash32 && agyHashSet.has(assigneeHash32)) {
      kind = 'exact';
      g3.agySha256Match++;
    } else if (wsPath) {
      const pool = prov === 'codex' || prov === 'pi'
        ? sessionsByProvider[prov]
        : [...sessionsByProvider.codex, ...sessionsByProvider.pi];
      const candidates = pool.filter((s) => {
        if (!s.cwd || !s.cwd.startsWith(wsPath)) return false;
        if (!createdMs || !s.startedAt) return true;
        return s.startedAt >= createdMs - 300_000 && s.startedAt <= (endedMs ?? createdMs + 3_600_000) + 300_000;
      });
      if (candidates.length > 0) {
        kind = 'inferred';
        g3.heuristicMatch++;
      } else {
        g3.unlinked++;
      }
    } else {
      g3.unlinked++;
    }
    if (!g3.byProvider[prov]) g3.byProvider[prov] = { exact: 0, inferred: 0, unlinked: 0 };
    g3.byProvider[prov][kind]++;
  }

  const agyDb = inspectAgySummariesDb(sampleOrcaSessionIds);

  const report = {
    meta: {
      node: process.version,
      historyDays: HISTORY_DAYS,
      generatedAt: new Date().toISOString(),
    },
    G1: g1.summary,
    G2: g2.summary,
    G3_historical: g3,
    G5: {
      codex: {
        ...codexStats,
        naiveOvercountRatio: codexStats.reportedFinalTotalTokens > 0
          ? round2(codexStats.naiveTotalTokens / codexStats.reportedFinalTotalTokens)
          : null,
        dedupVsFinalDelta: codexStats.dedupTotalTokens - codexStats.reportedFinalTotalTokens,
      },
      pi: {
        ...piStats,
        sumCostUsd: round2(piStats.sumCostUsd),
      },
      agy: {
        ...agyStats,
        invokeSubagentArgKeys: [...agyStats.invokeSubagentArgKeys],
        summariesDb: agyDb,
      },
    },
    G6: {
      filesDiscovered: {
        codex: codexAll.length,
        pi: piAll.length,
        agyOrca: agyOrcaAll.length,
        agyGemini: agyGemAll.length,
      },
      filesWithin14d: {
        codex: codex14.length,
        pi: pi14.length,
        agyOrca: agyOrca14.length,
        agyGemini: agyGem14.length,
        total: warmFiles.length,
      },
      mbScanned14d: round1(bytesScanned / 1_048_576),
      coldScanMs: coldMs,
      warmStatScanMs: warmMs,
      warmCacheHits: cacheHits,
      memoryMb: {
        start: startMem,
        afterCold: afterColdMem,
        peakRss: round1(peakRssMb),
        peakHeapUsed: round1(peakHeapMb),
        under250MbLimit: peakRssMb < 250,
      },
      ipcPayloadBytes: {
        overviewDtoBytes,
        treeDtoBytes,
        requestsPage50Bytes,
        allFarUnder1MiB: Math.max(overviewDtoBytes, treeDtoBytes, requestsPage50Bytes) < 256 * 1024,
      },
    },
  };

  if (SUMMARY_ONLY) {
    console.log(JSON.stringify({
      G1_workerList: report.G1.workerList,
      G1_briefExternal: report.G1.briefExternalProbe,
      G2_runsCount: report.G2.runsInspected.length,
      G3_historical: { exact: g3.directAssigneeMatch + g3.agySha256Match, directAssigneeMatch: g3.directAssigneeMatch, agySha256Match: g3.agySha256Match, inferred: g3.heuristicMatch, unlinked: g3.unlinked },
      G5_codex: { files: codexStats.files, dupEvents: codexStats.dupTokenCountEvents, naiveMismatchFiles: codexStats.filesWithNaiveMismatch, dedupMismatchFiles: codexStats.filesWithDedupMismatch, inputInclViolations: codexStats.inputInclEqViolations },
      G5_pi: { files: piStats.files, eqExcludesCache: piStats.eqExcludesCache, eqIncludesCache: piStats.eqIncludesCache, eqOther: piStats.eqOther, costFromProviderTrue: piStats.costFromProviderTrue, hasCost: piStats.hasCost },
      G5_agy: { files: agyStats.files, cacheGtInput: agyStats.cacheGtInput, invokeSubagentCalls: agyStats.invokeSubagentCalls, dbDirMatch: agyDb.dirHashMatchesOrcaSessionId },
      G6: report.G6,
    }, null, 2));
  } else {
    console.log(JSON.stringify(report, null, 2));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
