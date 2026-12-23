/**
 * Lightweight, bounded-memory tracker for Layer 1 hooks (`agent.launch.before`,
 * `agent.prompt.before`) and `agent.status.changed` events.
 * Every operation completes in <1ms and never blocks agent launch/prompt delivery.
 */
import type { PresetMeta } from '../../domain/model'

export interface LaunchBinding {
  traceId: string
  agent: string
  workspaceId: string | null
  launchedAt: number
}

export interface PromptBinding {
  terminalId: string
  agent: string | null
  runId: string | null
  taskId: string | null
  dispatchId: string | null
  specMeta: PresetMeta | null
  promptedAt: number
}

export interface ExactSessionBinding {
  dispatchId: string
  sessionId: string
  terminalId: string | null
  boundAt: number
  source: 'hook_prompt'
}

export interface StatusInterval {
  kind: 'active' | 'wait'
  startMs: number
  endMs: number | null
}

export interface RuntimeBindingsSnapshot {
  dispatchToSession: ReadonlyMap<string, ExactSessionBinding>
  terminalToSession: ReadonlyMap<string, string>
  paneToSession: ReadonlyMap<string, string>
  intervalsByTerminal: ReadonlyMap<string, readonly StatusInterval[]>
  intervalsBySession: ReadonlyMap<string, readonly StatusInterval[]>
  latestStatusBySession: ReadonlyMap<string, { state: 'working' | 'blocked' | 'waiting' | 'done'; updatedAt: number }>
}

export interface PersistedBindingsPayload {
  version: 1
  exactBindings: ExactSessionBinding[]
  promptBindings: Array<[string, PromptBinding]>
}

const MAX_BINDINGS = 500
const MAX_INTERVALS_PER_KEY = 200

function evictOldest<K, V>(map: Map<K, V>, max: number): void {
  while (map.size > max) {
    const firstKey = map.keys().next().value
    if (firstKey === undefined) break
    map.delete(firstKey)
  }
}

export function extractMetaComment(text: string): PresetMeta | null {
  const m = text.match(/<!--\s*meta:\s*(\{[\s\S]*?\})\s*-->/)
  if (!m) return null
  try {
    const parsed = JSON.parse(m[1]) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const rec = parsed as Record<string, unknown>
    const out: PresetMeta = {
      presetId: typeof rec.presetId === 'string' && rec.presetId ? rec.presetId : 'meta',
    }
    if (typeof rec.role === 'string' && rec.role) out.role = rec.role
    if (typeof rec.wave === 'number' || typeof rec.wave === 'string') out.wave = rec.wave
    if (typeof rec.issue === 'number' || typeof rec.issue === 'string') out.issue = rec.issue
    if (typeof rec.ticket === 'number' || typeof rec.ticket === 'string') out.ticket = rec.ticket
    if (typeof rec.round === 'number' && Number.isFinite(rec.round)) out.round = rec.round
    if (typeof rec.pr === 'number' && Number.isFinite(rec.pr)) out.pr = rec.pr
    return out
  } catch {
    return null
  }
}

export function parseOrchestrationPrompt(prompt: string): {
  runId: string | null
  taskId: string | null
  dispatchId: string | null
  specMeta: PresetMeta | null
} {
  const runMatch = prompt.match(/\brun_[a-z0-9]{4,}\b/i)
  const taskMatch = prompt.match(/\btask_[a-z0-9]{4,}\b/i)
  const dispMatch = prompt.match(/\bctx_[a-z0-9]{4,}\b/i)
  return {
    runId: runMatch ? runMatch[0] : null,
    taskId: taskMatch ? taskMatch[0] : null,
    dispatchId: dispMatch ? dispMatch[0] : null,
    specMeta: extractMetaComment(prompt),
  }
}

function appendInterval(map: Map<string, StatusInterval[]>, key: string, state: string, ts: number): void {
  if (!key) return
  let list = map.get(key)
  if (!list) {
    list = []
    map.set(key, list)
    evictOldest(map, MAX_BINDINGS)
  }

  const last = list.length > 0 ? list[list.length - 1] : null
  const nextKind: 'active' | 'wait' | null =
    state === 'working' ? 'active' : state === 'blocked' || state === 'waiting' ? 'wait' : null

  if (last && last.endMs === null) {
    if (nextKind === last.kind) return
    if (ts >= last.startMs) last.endMs = ts
  }

  if (nextKind) {
    list.push({ kind: nextKind, startMs: ts, endMs: null })
    if (list.length > MAX_INTERVALS_PER_KEY) {
      list.splice(0, list.length - MAX_INTERVALS_PER_KEY)
    }
  }
}

export class RuntimeTracker {
  private seq = 0
  private readonly launches = new Map<string, LaunchBinding>()
  private readonly promptByTerminal = new Map<string, PromptBinding>()
  private readonly promptByDispatch = new Map<string, PromptBinding>()
  private readonly exactByDispatch = new Map<string, ExactSessionBinding>()
  private readonly terminalToSession = new Map<string, string>()
  private readonly paneToSession = new Map<string, string>()
  private readonly intervalsByTerminal = new Map<string, StatusInterval[]>()
  private readonly intervalsBySession = new Map<string, StatusInterval[]>()
  private readonly latestStatusBySession = new Map<
    string,
    { state: 'working' | 'blocked' | 'waiting' | 'done'; updatedAt: number }
  >()

  recordLaunch(event: {
    agent: string
    workspaceId: string | null
    terminalId?: string
    env: Record<string, string>
  }): Record<string, string> {
    const now = Date.now()
    const traceId = `ins_${now.toString(36)}_${(++this.seq).toString(36)}`
    if (event.terminalId) {
      this.launches.set(event.terminalId, {
        traceId,
        agent: event.agent,
        workspaceId: event.workspaceId ?? null,
        launchedAt: now,
      })
      evictOldest(this.launches, MAX_BINDINGS)
    }
    return { ...event.env, INSIGHTER_TRACE_ID: traceId }
  }

  /**
   * Returns true if a new Layer 1 exact binding was promoted (caller should persist).
   */
  recordPrompt(event: {
    agent: string | null
    terminalId: string
    prompt: string
    inputKind: 'driving' | 'orchestration' | 'launch'
  }): boolean {
    if (event.inputKind !== 'orchestration' || !event.terminalId) return false
    const parsed = parseOrchestrationPrompt(event.prompt)
    if (!parsed.dispatchId && !parsed.taskId && !parsed.runId) return false

    const binding: PromptBinding = {
      terminalId: event.terminalId,
      agent: event.agent ?? null,
      runId: parsed.runId,
      taskId: parsed.taskId,
      dispatchId: parsed.dispatchId,
      specMeta: parsed.specMeta,
      promptedAt: Date.now(),
    }
    this.promptByTerminal.set(event.terminalId, binding)
    evictOldest(this.promptByTerminal, MAX_BINDINGS)
    if (parsed.dispatchId) {
      this.promptByDispatch.set(parsed.dispatchId, binding)
      evictOldest(this.promptByDispatch, MAX_BINDINGS)
      // If sessionId was already observed on this terminal earlier, promote immediately.
      const existingSid = this.terminalToSession.get(event.terminalId)
      if (existingSid) {
        this.exactByDispatch.set(parsed.dispatchId, {
          dispatchId: parsed.dispatchId,
          sessionId: existingSid,
          terminalId: event.terminalId,
          boundAt: Date.now(),
          source: 'hook_prompt',
        })
        evictOldest(this.exactByDispatch, MAX_BINDINGS)
        return true
      }
    }
    return false
  }

  /**
   * Returns true if a new Layer 1 exact binding was created or updated.
   */
  recordStatusChanged(payload: {
    terminalId?: string
    paneKey: string
    state: 'working' | 'blocked' | 'waiting' | 'done'
    receivedAt: number
    sessionId?: string
  }): boolean {
    const ts = Number.isFinite(payload.receivedAt) ? payload.receivedAt : Date.now()
    let promoted = false

    if (payload.terminalId) {
      appendInterval(this.intervalsByTerminal, payload.terminalId, payload.state, ts)
    }
    if (payload.sessionId) {
      appendInterval(this.intervalsBySession, payload.sessionId, payload.state, ts)
      this.latestStatusBySession.set(payload.sessionId, { state: payload.state, updatedAt: ts })
      evictOldest(this.latestStatusBySession, MAX_BINDINGS)
      if (payload.paneKey) {
        this.paneToSession.set(payload.paneKey, payload.sessionId)
        evictOldest(this.paneToSession, MAX_BINDINGS)
      }
      if (payload.terminalId) {
        this.terminalToSession.set(payload.terminalId, payload.sessionId)
        evictOldest(this.terminalToSession, MAX_BINDINGS)
        const prompt = this.promptByTerminal.get(payload.terminalId)
        if (prompt?.dispatchId) {
          const prev = this.exactByDispatch.get(prompt.dispatchId)
          if (!prev || prev.sessionId !== payload.sessionId) {
            this.exactByDispatch.set(prompt.dispatchId, {
              dispatchId: prompt.dispatchId,
              sessionId: payload.sessionId,
              terminalId: payload.terminalId,
              boundAt: ts,
              source: 'hook_prompt',
            })
            evictOldest(this.exactByDispatch, MAX_BINDINGS)
            promoted = true
          }
        }
      }
    }
    return promoted
  }

  snapshot(): RuntimeBindingsSnapshot {
    return {
      dispatchToSession: this.exactByDispatch,
      terminalToSession: this.terminalToSession,
      paneToSession: this.paneToSession,
      intervalsByTerminal: this.intervalsByTerminal,
      intervalsBySession: this.intervalsBySession,
      latestStatusBySession: this.latestStatusBySession,
    }
  }

  exportPersistedBindings(): PersistedBindingsPayload {
    const exactBindings = [...this.exactByDispatch.values()].slice(-200)
    const promptBindings = [...this.promptByTerminal.entries()].slice(-100)
    return { version: 1, exactBindings, promptBindings }
  }

  importPersistedBindings(raw: unknown): void {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
    const rec = raw as Partial<PersistedBindingsPayload>
    if (rec.version !== 1) return
    if (Array.isArray(rec.exactBindings)) {
      for (const item of rec.exactBindings) {
        if (item && typeof item.dispatchId === 'string' && typeof item.sessionId === 'string') {
          this.exactByDispatch.set(item.dispatchId, item)
          if (item.terminalId) this.terminalToSession.set(item.terminalId, item.sessionId)
        }
      }
      evictOldest(this.exactByDispatch, MAX_BINDINGS)
    }
    if (Array.isArray(rec.promptBindings)) {
      for (const pair of rec.promptBindings) {
        if (Array.isArray(pair) && typeof pair[0] === 'string' && pair[1] && typeof pair[1] === 'object') {
          this.promptByTerminal.set(pair[0], pair[1])
          if (pair[1].dispatchId) this.promptByDispatch.set(pair[1].dispatchId, pair[1])
        }
      }
      evictOldest(this.promptByTerminal, MAX_BINDINGS)
    }
  }
}
