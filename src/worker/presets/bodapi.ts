/**
 * Optional `bodapi` workflow Preset adapter (Phase 4).
 * Parses Role / Wave / Issue / Ticket / PR / Round & `<!-- bodapi-implement -->`
 * markers from standardized specs and real historical Chinese task titles, and
 * emits a compact Wave Retrospective DTO.
 */
import type { PresetMeta } from '../../domain/model'
import type {
  RetroBottleneckRow,
  ReviewKind,
  RoleAgentModelRow,
  RoleMetricRow,
  RunGraphResponse,
  TicketRetroRow,
  TreeNodeDto,
  WaveRetrospectiveDto,
} from '../../protocol'
import type { RunSnapshot } from '../collectors/orca-cli'
import { extractMetaComment } from '../store/runtime-tracker'
import type { PresetAdapter } from './default'

const MAX_MATRIX_ROWS = 20
const MAX_TICKET_ROWS = 15

const CN_NUM: Record<string, number> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
}

export interface BodapiParsedMeta {
  meta: PresetMeta | null
  reviewKind: ReviewKind | null
  hasBodapiMarker: boolean
}

function parseNumToken(raw: string): number | null {
  if (/^\d+$/.test(raw)) return Number(raw)
  return CN_NUM[raw] ?? null
}

function parseBodapiComment(spec: string): { meta: PresetMeta | null; found: boolean } {
  const m = spec.match(/<!--\s*bodapi-implement\b([\s\S]*?)-->/i)
  if (!m) {
    return { meta: null, found: /bodapi-implement/i.test(spec) }
  }
  const body = m[1].trim()
  if (!body) return { meta: { presetId: 'bodapi' }, found: true }

  if (body.startsWith('{')) {
    try {
      const rec = JSON.parse(body) as Record<string, unknown>
      if (rec && typeof rec === 'object' && !Array.isArray(rec)) {
        const meta: PresetMeta = { presetId: 'bodapi' }
        if (typeof rec.role === 'string' && rec.role) meta.role = rec.role.toLowerCase()
        if (typeof rec.wave === 'number' || typeof rec.wave === 'string') meta.wave = rec.wave
        if (typeof rec.issue === 'number' || typeof rec.issue === 'string') meta.issue = rec.issue
        if (typeof rec.ticket === 'number' || typeof rec.ticket === 'string') meta.ticket = rec.ticket
        if (typeof rec.round === 'number' && Number.isFinite(rec.round)) meta.round = rec.round
        if (typeof rec.pr === 'number' && Number.isFinite(rec.pr)) meta.pr = rec.pr
        return { meta, found: true }
      }
    } catch {
      // Fall through to key=value parsing
    }
  }

  const meta: PresetMeta = { presetId: 'bodapi' }
  const kvRegex = /\b(wave|issue|ticket|role|round|pr)\s*[:=]\s*["']?([a-zA-Z0-9_-]+)["']?/gi
  let kv: RegExpExecArray | null
  while ((kv = kvRegex.exec(body)) !== null) {
    const key = kv[1].toLowerCase()
    const val = kv[2]
    if (key === 'role') meta.role = val.toLowerCase()
    else if (key === 'wave') meta.wave = /^\d+$/.test(val) ? Number(val) : val
    else if (key === 'issue') meta.issue = /^\d+$/.test(val) ? Number(val) : val
    else if (key === 'ticket') meta.ticket = /^\d+$/.test(val) ? Number(val) : val
    else if (key === 'round' && /^\d+$/.test(val)) meta.round = Number(val)
    else if (key === 'pr' && /^\d+$/.test(val)) meta.pr = Number(val)
  }
  return { meta, found: true }
}

export function parseBodapiMeta(
  spec: string | null | undefined,
  title: string | null | undefined,
  opts?: { isFollowUp?: boolean; isRetry?: boolean }
): BodapiParsedMeta {
  const safeSpec = typeof spec === 'string' ? spec : ''
  const safeTitle = typeof title === 'string' ? title : ''
  const combinedHead = `${safeTitle}\n${safeSpec.slice(0, 400)}`

  const commentRes = safeSpec ? parseBodapiComment(safeSpec) : { meta: null, found: false }
  const layer3Meta = safeSpec ? extractMetaComment(safeSpec) : null

  const out: PresetMeta = { presetId: 'bodapi' }
  let hasStructured = false

  // Wave extraction: [W4], Wave 4, W4-, -wave2
  const waveM =
    combinedHead.match(/\[W(\d+[a-z]?)\]/i) ??
    combinedHead.match(/\bWave\s*(\d+[a-z]?)\b/i) ??
    safeTitle.match(/\bW(\d+)-/i) ??
    safeTitle.match(/-wave(\d+)\b/i)
  if (waveM) {
    out.wave = /^\d+$/.test(waveM[1]) ? Number(waveM[1]) : waveM[1]
    hasStructured = true
  }

  // PR number extraction: PR #1234
  const prM = combinedHead.match(/\bPR\s*#(\d+)\b/i)
  if (prM) {
    out.pr = Number(prM[1])
    hasStructured = true
  }

  // Issue / Ticket numbers: #1160 (ignore PR # already captured)
  const hashMatches = [...safeTitle.matchAll(/#(\d{3,5})\b/g)]
    .map((m) => Number(m[1]))
    .filter((n) => n !== out.pr)
  if (hashMatches.length === 0) {
    const specHashes = [...safeSpec.slice(0, 260).matchAll(/#(\d{3,5})\b/g)]
      .map((m) => Number(m[1]))
      .filter((n) => n !== out.pr)
    hashMatches.push(...specHashes)
  }
  if (hashMatches.length > 0) {
    const unique = [...new Set(hashMatches)]
    out.issue = unique[0]
    out.ticket = unique.length > 1 ? unique[unique.length - 1] : unique[0]
    hasStructured = true
  }

  // Round extraction: -R2, R1, 第二轮, 二审
  let round: number | null = null
  const rBracket = safeTitle.match(/\[(?:Coordinator|Implementer|Reviewer|Fixer)-R(\d+)\]/i)
  const rToken = safeTitle.match(/\bR(\d+)\b/)
  const cnRound = safeTitle.match(/第([一二三四五六七八九\d]+)轮/)
  const cnAudit = safeTitle.match(/([一二三四五六七八九\d]+)审/)
  if (rBracket) round = Number(rBracket[1])
  else if (rToken) round = Number(rToken[1])
  else if (cnRound) round = parseNumToken(cnRound[1])
  else if (cnAudit) round = parseNumToken(cnAudit[1])
  if (round !== null && round > 0) {
    out.round = round
    hasStructured = true
  }

  // Role & reviewKind classification
  let role: string | null = null
  let reviewKind: ReviewKind | null = null
  const isFixWord = /返修|仅修|修复|回归|补.*证据|\bfixer\b/i.test(safeTitle)
  const isReviewWord = /\[reviewer|\breviewer\b|审查|复审|复核|全审|三轴|二审|三审|四审/i.test(safeTitle)
  const isCoordWord = /\[coordinator|\bcoordinator\b|协调/i.test(safeTitle)
  const isImplWord = /\[implementer|\bimplementer\b/i.test(safeTitle)

  if (isCoordWord) {
    role = 'coordinator'
    hasStructured = true
  } else if (isReviewWord && !isFixWord) {
    role = 'reviewer'
    hasStructured = true
    const isIncremental =
      /增量|复审|复核|专项复核|第二轮|二审|三审|四审|五审|incremental/i.test(safeTitle) ||
      (round !== null && round >= 2)
    reviewKind = isIncremental ? 'incremental' : 'full'
  } else if (isFixWord) {
    role = 'fixer'
    hasStructured = true
  } else if (isImplWord) {
    role = 'implementer'
    hasStructured = true
  } else if (opts?.isFollowUp || opts?.isRetry) {
    role = 'fixer'
    hasStructured = true
  } else if (hasStructured) {
    role = 'implementer'
  }
  if (role) out.role = role

  // Merge priority: parsed title/head < bodapi comment < Layer 3 <!-- meta: ... -->
  const merged: PresetMeta = { ...out }
  if (commentRes.meta) {
    Object.assign(merged, commentRes.meta)
    merged.presetId = 'bodapi'
    hasStructured = true
  }
  if (layer3Meta) {
    Object.assign(merged, layer3Meta)
    merged.presetId = 'bodapi'
    hasStructured = true
  }

  // Refine reviewKind if merged role is reviewer and reviewKind wasn't decided yet
  if (merged.role === 'reviewer' && reviewKind === null) {
    const rVal = typeof merged.round === 'number' ? merged.round : null
    reviewKind =
      rVal !== null && rVal >= 2
        ? 'incremental'
        : /增量|复审|复核|专项复核|incremental/i.test(safeTitle)
          ? 'incremental'
          : 'full'
  }

  return {
    meta: hasStructured ? merged : null,
    reviewKind,
    hasBodapiMarker: commentRes.found,
  }
}

interface MetricAcc {
  tasks: Set<string>
  dispatches: number
  tokens: number
  activeMs: number
}

function addMetricAcc(acc: MetricAcc, taskId: string, node: TreeNodeDto): void {
  acc.tasks.add(taskId)
  acc.dispatches++
  acc.tokens += node.tokens
  acc.activeMs += node.activeMs
}

function newAcc(): MetricAcc {
  return { tasks: new Set(), dispatches: 0, tokens: 0, activeMs: 0 }
}

export const bodapiPreset: PresetAdapter = {
  id: 'bodapi',

  detect(snapshot: RunSnapshot, graph: RunGraphResponse): boolean {
    if (snapshot.workers.some((w) => (w.projection?.workspace?.id ?? '').toLowerCase().includes('bodapi'))) {
      return true
    }
    if (snapshot.tasks.some((t) => typeof t.spec === 'string' && /bodapi-implement/i.test(t.spec))) {
      return true
    }
    const objHit = /\bWave\s*\d+|\[W\d+\]|bodapi/i.test(graph.run.objective)
    let matchedTitles = 0
    for (const t of snapshot.tasks) {
      const title = `${t.display_name ?? ''} ${t.task_title ?? ''}`
      if (/\bWave\s*\d+|\[W\d+\]|审查|返修|复审|复核/i.test(title)) matchedTitles++
    }
    return objHit || matchedTitles >= 2
  },

  apply(graph: RunGraphResponse, snapshot: RunSnapshot): RunGraphResponse {
    const taskById = new Map(snapshot.tasks.map((t) => [t.id, t]))
    const waves = new Set<string>()
    const issues = new Set<number>()
    const tickets = new Set<number>()
    const prs = new Set<number>()
    let matchedTasks = 0
    let bodapiMarkerCount = 0
    let fixerTaskCount = 0
    let maxRound = 0
    let fullReviewCount = 0
    let incrementalReviewCount = 0

    const roleMap = new Map<string, MetricAcc>()
    const matrixMap = new Map<string, { role: string; provider: string; model: string; acc: MetricAcc }>()
    const ticketMap = new Map<string, { wave: string | null; tasks: Set<string>; reworkCount: number; reviewCount: number; tokens: number }>()
    const nodePresetMeta = new Map<string, PresetMeta>()

    function walk(node: TreeNodeDto, inheritedMeta: PresetMeta | null, parentTaskId: string): TreeNodeDto {
      let nextNode: TreeNodeDto = { ...node }
      let effectiveMeta = inheritedMeta
      let curTaskId = parentTaskId

      if (node.kind === 'task') {
        const rawTask = taskById.get(node.id.replace(/^task:/, ''))
        curTaskId = node.id
        const parsed = parseBodapiMeta(rawTask?.spec, node.title, {
          isFollowUp: node.isFollowUp,
          isRetry: node.isRetry,
        })
        if (parsed.hasBodapiMarker) bodapiMarkerCount++
        if (parsed.meta) {
          matchedTasks++
          nextNode.presetMeta = parsed.meta
          nodePresetMeta.set(node.id, parsed.meta)
          effectiveMeta = parsed.meta
          if (parsed.meta.wave !== undefined) waves.add(String(parsed.meta.wave))
          if (typeof parsed.meta.issue === 'number') issues.add(parsed.meta.issue)
          if (typeof parsed.meta.ticket === 'number') tickets.add(parsed.meta.ticket)
          if (typeof parsed.meta.pr === 'number') prs.add(parsed.meta.pr)
          if (typeof parsed.meta.round === 'number' && parsed.meta.round > maxRound) maxRound = parsed.meta.round
          if (parsed.meta.role === 'fixer') fixerTaskCount++
          if (parsed.meta.role === 'reviewer') {
            if (parsed.reviewKind === 'incremental') incrementalReviewCount++
            else fullReviewCount++
          }

          const tKey =
            parsed.meta.ticket !== undefined
              ? `#${parsed.meta.ticket}`
              : parsed.meta.issue !== undefined
                ? `#${parsed.meta.issue}`
                : '未标票'
          let tb = ticketMap.get(tKey)
          if (!tb) {
            tb = {
              wave: parsed.meta.wave !== undefined ? String(parsed.meta.wave) : null,
              tasks: new Set(),
              reworkCount: 0,
              reviewCount: 0,
              tokens: 0,
            }
            ticketMap.set(tKey, tb)
          }
          tb.tasks.add(curTaskId)
          if (parsed.meta.role === 'fixer' || node.isFollowUp || node.isRetry) tb.reworkCount++
          if (parsed.meta.role === 'reviewer') tb.reviewCount++
          tb.tokens += node.tokens
        }
      } else if (node.kind === 'dispatch') {
        if (effectiveMeta) {
          const cloned = { ...effectiveMeta }
          nextNode.presetMeta = cloned
          nodePresetMeta.set(node.id, cloned)
        }
        const role = effectiveMeta?.role ?? 'other'
        const provider = node.provider ?? 'unknown'
        const model = node.model ?? '未知模型'

        let rAcc = roleMap.get(role)
        if (!rAcc) {
          rAcc = newAcc()
          roleMap.set(role, rAcc)
        }
        addMetricAcc(rAcc, curTaskId, node)

        const mKey = `${role}::${provider}::${model}`
        let mEntry = matrixMap.get(mKey)
        if (!mEntry) {
          mEntry = { role, provider, model, acc: newAcc() }
          matrixMap.set(mKey, mEntry)
        }
        addMetricAcc(mEntry.acc, curTaskId, node)
      }

      if (node.children.length > 0) {
        nextNode.children = node.children.map((ch) => walk(ch, effectiveMeta, curTaskId))
      }
      return nextNode
    }

    const enrichedTree = walk(graph.tree, null, graph.tree.id)
    const runParsed = parseBodapiMeta(null, graph.run.objective)
    const runMeta = runParsed.meta
    if (runMeta) {
      if (runMeta.wave !== undefined) waves.add(String(runMeta.wave))
      if (typeof runMeta.issue === 'number') issues.add(runMeta.issue)
      if (typeof runMeta.pr === 'number') prs.add(runMeta.pr)
    }

    const totalTokens = graph.summary.tokens
    const roleBreakdown: RoleMetricRow[] = [...roleMap.entries()]
      .map(([role, acc]) => ({
        role,
        tasks: acc.tasks.size,
        dispatches: acc.dispatches,
        tokens: acc.tokens,
        activeMs: acc.activeMs,
        sharePct: totalTokens > 0 ? Math.round((acc.tokens / totalTokens) * 1000) / 10 : 0,
      }))
      .sort((a, b) => b.tokens - a.tokens || b.dispatches - a.dispatches)

    const roleAgentModelMatrix: RoleAgentModelRow[] = [...matrixMap.values()]
      .map(({ role, provider, model, acc }) => ({
        role,
        provider,
        model,
        tasks: acc.tasks.size,
        dispatches: acc.dispatches,
        tokens: acc.tokens,
        activeMs: acc.activeMs,
        sharePct: totalTokens > 0 ? Math.round((acc.tokens / totalTokens) * 1000) / 10 : 0,
      }))
      .sort((a, b) => b.tokens - a.tokens || b.dispatches - a.dispatches)
      .slice(0, MAX_MATRIX_ROWS)

    const ticketBreakdown: TicketRetroRow[] = [...ticketMap.entries()]
      .map(([ticket, t]) => ({
        ticket,
        wave: t.wave,
        tasks: t.tasks.size,
        reworkCount: t.reworkCount,
        reviewCount: t.reviewCount,
        tokens: t.tokens,
      }))
      .sort((a, b) => b.tokens - a.tokens || b.reworkCount - a.reworkCount)
      .slice(0, MAX_TICKET_ROWS)

    const waitRatioPct =
      graph.summary.wallMs > 0
        ? Math.round((graph.summary.waitMs / graph.summary.wallMs) * 1000) / 10
        : null

    const enrichedLanes = graph.timeline.lanes.map((lane) => {
      if (lane.kind === 'subagent') return lane
      const pm = nodePresetMeta.get(lane.nodeId) ?? (lane.parentId ? nodePresetMeta.get(lane.parentId) : undefined)
      return pm ? { ...lane, presetMeta: { ...pm } } : lane
    })

    const primaryLanes = enrichedLanes.filter((l) => l.kind !== 'subagent')
    const bottleneckSource = primaryLanes.length > 0 ? primaryLanes : enrichedLanes
    const bottlenecks: RetroBottleneckRow[] = [...bottleneckSource]
      .sort((a, b) => b.wallMs - a.wallMs || b.waitMs - a.waitMs || b.tokens - a.tokens)
      .slice(0, 8)
      .map((lane) => {
        const row: RetroBottleneckRow = {
          nodeId: lane.nodeId,
          title: lane.title,
          role: lane.presetMeta?.role ?? 'other',
          wallMs: lane.wallMs,
          activeMs: lane.activeMs,
          waitMs: lane.waitMs,
          tokens: lane.tokens,
        }
        if (lane.provider !== undefined) row.provider = lane.provider
        return row
      })

    const retrospective: WaveRetrospectiveDto = {
      presetId: 'bodapi',
      matchedTasks,
      totalTasks: snapshot.tasks.length,
      waves: [...waves].sort(),
      issues: [...issues].sort((a, b) => a - b),
      tickets: [...tickets].sort((a, b) => a - b),
      prs: [...prs].sort((a, b) => a - b),
      bodapiMarkerCount,
      fixerTaskCount,
      followUpCount: graph.summary.followUpCount,
      retryCount: graph.summary.retryCount,
      maxRound,
      fullReviewCount,
      incrementalReviewCount,
      waitRatioPct,
      roleBreakdown,
      roleAgentModelMatrix,
      ticketBreakdown,
      bottlenecks,
    }

    const nextRun = { ...graph.run }
    if (runMeta) nextRun.presetMeta = runMeta

    return {
      ...graph,
      presetId: 'bodapi',
      run: nextRun,
      tree: enrichedTree,
      timeline: { ...graph.timeline, lanes: enrichedLanes },
      retrospective,
    }
  },
}
