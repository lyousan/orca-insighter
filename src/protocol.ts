/**
 * Shared panel <-> worker contract, declared once via `declare module 'orca'`.
 */
import type { AgentProvider, CostKind, DispatchNode, DurationKind, LinkConfidence, PresetMeta, RelationEdge } from './domain/model'

export type OverviewScope = 'workspace' | 'all'
export type RankingDimension = 'agent' | 'model' | 'worktree' | 'session'

export interface OverviewQuery {
  scope?: OverviewScope
  days?: number
  agent?: AgentProvider | 'all'
  model?: string | null
  worktree?: string | null
}

export interface OverviewKpis {
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  totalTokens: number
  /** null when (input + cacheRead + cacheWrite) === 0 */
  cacheHitRate: number | null
  totalCostUsd: number
  reportedCostUsd: number
  estimatedCostUsd: number
  unknownCostRequests: number
  unknownModels: string[]
  wallMs: number
  activeMs: number
  waitMs: number
  peakContextUsed: number | null
  peakContextWindow: number | null
  peakContextPct: number | null
  transcriptBytes: number
  artifactsBytes: number
  sessionCount: number
  requestCount: number
}

export interface RankingRow {
  key: string
  label: string
  sublabel?: string
  provider?: AgentProvider
  tokens: number
  costUsd: number
  costKind: 'reported' | 'estimated' | 'mixed' | 'unknown'
  requests: number
  sessions: number
  sharePct: number
}

export interface ContextCurvePoint {
  timestamp: number
  contextUsed: number
  contextPct: number | null
  provider: AgentProvider
  sessionId: string
}

export interface OverviewResponse {
  generatedAt: number
  scope: OverviewScope
  historyDays: number
  activeWorkspacePath: string | null
  activeWorkspaceName: string | null
  filters: {
    agent: AgentProvider | 'all'
    model: string | null
    worktree: string | null
  }
  kpis: OverviewKpis
  contextCurve: ContextCurvePoint[]
  rankings: Record<RankingDimension, RankingRow[]>
  filterOptions: {
    models: string[]
    worktrees: string[]
  }
  warnings: {
    pricingOverrideError: string | null
    parseErrors: number
    truncatedWorktrees: boolean
  }
  indexing: {
    inProgress: boolean
    lastScanAt: number | null
    lastScanMs: number
    fileCount: number
    cacheHits: number
  }
}

export interface RefreshResult {
  lastScanAt: number
  lastScanMs: number
  fileCount: number
  reparsedFiles: number
  appendedFiles: number
  cacheHits: number
  parseErrors: number
}

export interface StatusResponse {
  version: string
  workerNode: string
  historyDays: number
  sqliteMode: 'node:sqlite' | 'sqlite3-cli' | 'none'
  activeWorkspacePath: string | null
  activeWorkspaceName: string | null
  lastScanAt: number | null
  lastScanMs: number
  indexedFiles: number
  indexedSessions: number
  indexedRequests: number
  parseErrors: number
  pricingOverrideError: string | null
  inProgress: boolean
  rssMb: number
}

export interface InsightUpdatedEvent {
  reason: 'scan' | 'workspace' | 'settings'
  timestamp: number
  statusBarText: string
}

// ---------- Phase 2: Orchestration Tree & Timeline DTOs ----------

export type TreeNodeKind = 'run' | 'task' | 'dispatch' | 'subagent'

export interface RunSummary {
  runId: string
  objective: string
  startedAt: number | null
  endedAt: number | null
  workerCount: number
  exactCount: number
  inferredCount: number
  unlinkedCount: number
  presetMeta?: PresetMeta
}

export interface RunsListResponse {
  generatedAt: number
  runs: RunSummary[]
  totalWorkers: number
  warnings: string[]
}

export interface TreeNodeDto {
  id: string
  parentId: string | null
  kind: TreeNodeKind
  title: string
  subtitle?: string
  status: string
  provider?: AgentProvider
  model?: string
  confidence: LinkConfidence
  linkSource: DispatchNode['linkSource'] | 'derived'
  reworkCount: number
  isFollowUp: boolean
  isRetry: boolean
  followUpOf: string | null
  retryOf: string | null
  deps: string[]
  startedAt: number | null
  endedAt: number | null
  wallMs: number
  activeMs: number
  waitMs: number
  tokens: number
  costUsd: number
  costKind: 'reported' | 'estimated' | 'mixed' | 'unknown'
  requestCount: number
  sessionId: string | null
  workspacePath: string | null
  waitingOnHuman: string | null
  presetMeta?: PresetMeta
  children: TreeNodeDto[]
}

export interface TimelineSegment {
  kind: 'active' | 'wait'
  startMs: number
  endMs: number
}

export interface TimelineLane {
  nodeId: string
  parentId: string | null
  kind: TreeNodeKind
  title: string
  groupAgent: string
  groupWorktree: string
  status: string
  confidence: LinkConfidence
  startedAt: number | null
  endedAt: number | null
  wallMs: number
  activeMs: number
  waitMs: number
  tokens: number
  costUsd: number
  segments: TimelineSegment[]
  deps: string[]
  followUpOf: string | null
  retryOf: string | null
}

export interface GateDto {
  id: string
  taskId: string | null
  status: string
  title: string
  createdAt: number | null
  resolvedAt: number | null
}

export type PresetId = 'default' | 'bodapi'
export type PresetMode = 'auto' | 'bodapi' | 'off'
export type ReviewKind = 'full' | 'incremental'

export interface RoleMetricRow {
  role: string
  tasks: number
  dispatches: number
  tokens: number
  costUsd: number
  costKind: 'reported' | 'estimated' | 'mixed' | 'unknown'
  activeMs: number
  sharePct: number
}

export interface RoleAgentModelRow {
  role: string
  provider: string
  model: string
  tasks: number
  dispatches: number
  tokens: number
  costUsd: number
  costKind: 'reported' | 'estimated' | 'mixed' | 'unknown'
  activeMs: number
  sharePct: number
}

export interface TicketRetroRow {
  ticket: string
  wave: string | null
  tasks: number
  reworkCount: number
  reviewCount: number
  tokens: number
  costUsd: number
}

export interface WaveRetrospectiveDto {
  presetId: 'bodapi'
  matchedTasks: number
  totalTasks: number
  waves: string[]
  issues: number[]
  tickets: number[]
  prs: number[]
  bodapiMarkerCount: number
  fixerTaskCount: number
  followUpCount: number
  retryCount: number
  maxRound: number
  fullReviewCount: number
  incrementalReviewCount: number
  waitRatioPct: number | null
  roleBreakdown: RoleMetricRow[]
  roleAgentModelMatrix: RoleAgentModelRow[]
  ticketBreakdown: TicketRetroRow[]
}

export interface RunGraphResponse {
  generatedAt: number
  presetId: PresetId
  retrospective: WaveRetrospectiveDto | null
  run: {
    runId: string
    objective: string
    startedAt: number | null
    endedAt: number | null
    coordinatorHandle: string | null
    presetMeta?: PresetMeta
  }
  summary: {
    taskCount: number
    dispatchCount: number
    subagentCount: number
    exactCount: number
    inferredCount: number
    unlinkedCount: number
    followUpCount: number
    retryCount: number
    gateCount: number
    tokens: number
    costUsd: number
    costKind: 'reported' | 'estimated' | 'mixed' | 'unknown'
    wallMs: number
    activeMs: number
    waitMs: number
  }
  tree: TreeNodeDto
  timeline: {
    minMs: number
    maxMs: number
    lanes: TimelineLane[]
  }
  edges: RelationEdge[]
  gates: GateDto[]
  warnings: string[]
}

// ---------- Phase 3: Per-Request Detail & On-Demand Worktree Space DTOs ----------

export type RequestsSort = 'time_desc' | 'tokens_desc' | 'cost_desc' | 'context_spike'

export interface RequestsQuery {
  scope?: OverviewScope
  days?: number
  agent?: AgentProvider | 'all'
  model?: string | null
  worktree?: string | null
  sessionIds?: string[]
  sort?: RequestsSort
  cursor?: string | null
  limit?: number
}

export interface RequestRowDto {
  requestId: string
  provider: AgentProvider
  sessionId: string
  timestamp: number
  model: string | null
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  totalTokens: number
  costUsd: number | null
  costKind: CostKind
  durationMs: number | null
  durationKind: DurationKind
  contextUsed: number | null
  contextWindow: number | null
  contextPct: number | null
  contextDelta: number | null
  summary: string
  cwd: string | null
  parentSessionId: string | null
  childSessionIds: string[]
  confidence: LinkConfidence
  linkSource: DispatchNode['linkSource'] | 'session_only'
  dispatchId: string | null
  taskId: string | null
  runId: string | null
}

export interface RequestsPageResponse {
  generatedAt: number
  items: RequestRowDto[]
  totalMatched: number
  nextCursor: string | null
  hasMore: boolean
  sort: RequestsSort
  limit: number
}

export interface WorktreeSpaceQuery {
  workspacePath?: string | null
  includeDisk?: boolean
  force?: boolean
}

export interface WorktreeSpaceResponse {
  workspacePath: string | null
  isGitRepo: boolean
  branch: string | null
  filesChanged: number
  insertions: number
  deletions: number
  untrackedFiles: number
  diskBytes: number | null
  diskMeasuredAt: number | null
  checkedAt: number
  warning: string | null
}

declare module 'orca' {
  interface PluginRequests {
    'insight.overview': { input: OverviewQuery | undefined; output: OverviewResponse }
    'insight.refresh': { input: { force?: boolean } | undefined; output: RefreshResult }
    'insight.status': { output: StatusResponse }
    'insight.runs': { input: { limit?: number; force?: boolean } | undefined; output: RunsListResponse }
    'insight.runGraph': {
      input: { runId: string; confidence?: LinkConfidence | 'all'; presetMode?: PresetMode; force?: boolean }
      output: RunGraphResponse
    }
    'insight.requests': { input: RequestsQuery | undefined; output: RequestsPageResponse }
    'insight.worktreeSpace': { input: WorktreeSpaceQuery | undefined; output: WorktreeSpaceResponse }
  }
  interface PluginPanelEvents {
    'insight.updated': InsightUpdatedEvent
  }
}
