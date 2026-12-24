/**
 * Shared panel <-> worker contract, declared once via `declare module 'orca'`.
 */
import type { AgentProvider, DispatchNode, DurationKind, LinkConfidence, PresetMeta, RelationEdge, SessionStatus } from './domain/model'
export type { SessionStatus }

export type OverviewScope = 'workspace' | 'all'
export type RankingDimension = 'agent' | 'model' | 'worktree' | 'session'

export interface OverviewQuery {
  scope?: OverviewScope
  days?: number
  agent?: AgentProvider | 'all'
  agents?: AgentProvider[]
  model?: string | null
  worktree?: string | null
  sessionId?: string | null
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
  wallMs: number
  activeMs: number
  waitMs: number
  sessionCount: number
  requestCount: number
}

export interface RankingRow {
  key: string
  label: string
  sublabel?: string
  provider?: AgentProvider
  tokens: number
  requests: number
  sessions: number
  sharePct: number
}

export interface WorkspaceFilterOption {
  path: string
  label: string
  kind: 'self' | 'child_worktree' | 'subdir' | 'workspace'
}

export interface SessionFilterOption {
  sessionId: string
  label: string
  provider: AgentProvider
}

export interface OverviewResponse {
  generatedAt: number
  scope: OverviewScope
  historyDays: number
  activeWorkspacePath: string | null
  activeWorkspaceName: string | null
  activeWorkspaceBranch: string | null
  filters: {
    agent: AgentProvider | 'all'
    model: string | null
    worktree: string | null
    sessionId: string | null
  }
  kpis: OverviewKpis
  rankings: Record<RankingDimension, RankingRow[]>
  filterOptions: {
    models: string[]
    worktrees: string[]
    worktreeOptions: WorkspaceFilterOption[]
    worktreeMode: 'children' | 'all'
    sessions: SessionFilterOption[]
  }
  warnings: {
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
  inProgress: boolean
  rssMb: number
}

export interface InsightUpdatedEvent {
  reason: 'scan' | 'workspace' | 'settings' | 'space'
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
  workspacePaths: string[]
  presetMeta?: PresetMeta
}

export interface RunsListResponse {
  generatedAt: number
  scope: OverviewScope
  activeWorkspacePath: string | null
  activeWorkspaceName: string | null
  totalRunsCount: number
  runs: RunSummary[]
  totalWorkers: number
  warnings: string[]
}

export interface SyncWorkspaceInput {
  context?: { workspaceId?: string; branch?: string; displayName?: string } | null
  locale?: string | null
}

export interface SyncWorkspaceResponse {
  activeWorkspacePath: string | null
  activeWorkspaceName: string | null
  activeWorkspaceBranch: string | null
  changed: boolean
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
  provider?: AgentProvider
  model?: string
  status: string
  confidence: LinkConfidence
  reworkCount: number
  isFollowUp: boolean
  isRetry: boolean
  startedAt: number | null
  endedAt: number | null
  wallMs: number
  activeMs: number
  waitMs: number
  tokens: number
  segments: TimelineSegment[]
  deps: string[]
  followUpOf: string | null
  retryOf: string | null
  presetMeta?: PresetMeta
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
}

export interface RetroBottleneckRow {
  nodeId: string
  title: string
  role: string
  provider?: AgentProvider
  wallMs: number
  activeMs: number
  waitMs: number
  tokens: number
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
  bottlenecks?: RetroBottleneckRow[]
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

export type RequestsSort = 'time_desc' | 'tokens_desc' | 'duration_desc' | 'context_spike'

export interface RequestsQuery {
  scope?: OverviewScope
  days?: number
  agent?: AgentProvider | 'all'
  agents?: AgentProvider[]
  model?: string | null
  worktree?: string | null
  sessionId?: string | null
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
  cacheHitRate: number | null
  durationMs: number | null
  durationKind: DurationKind
  tokensPerSec: number | null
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

export interface WorktreeSpacePoint {
  timestamp: number
  diskBytes: number
  deltaBytes: number
  filesChanged: number
  insertions: number
  deletions: number
  untrackedFiles: number
}

export interface DiskSpaceNodeDto {
  name: string
  relPath: string
  bytes: number
  sharePct: number
  kind: 'dir' | 'file' | 'other'
  children: DiskSpaceNodeDto[]
}

export interface WorktreeSpaceResponse {
  workspacePath: string | null
  isGitRepo: boolean
  branch: string | null
  filesChanged: number
  insertions: number
  deletions: number
  untrackedFiles: number
  filesChangedDelta: number | null
  linesDelta: number | null
  diskBytes: number | null
  diskDeltaBytes: number | null
  diskSessionDeltaBytes: number | null
  diskMeasuredAt: number | null
  diskBreakdown: DiskSpaceNodeDto[]
  history: WorktreeSpacePoint[]
  pollIntervalSec: number
  checkedAt: number
  warning: string | null
}

// ---------- Sessions Dimension DTOs ----------

export type SessionsSort = 'time_desc' | 'tokens_desc' | 'context_peak' | 'requests_desc'

export interface SessionsQuery {
  scope?: OverviewScope
  days?: number
  agent?: AgentProvider | 'all'
  agents?: AgentProvider[]
  model?: string | null
  worktree?: string | null
  status?: SessionStatus | 'all'
  statuses?: SessionStatus[]
  confidence?: LinkConfidence | 'all'
  confidences?: LinkConfidence[]
  sort?: SessionsSort
  limit?: number
}

export interface SessionContextPoint {
  timestamp: number
  contextUsed: number
  contextPct: number | null
}

export interface SessionSummaryDto {
  sessionId: string
  provider: AgentProvider
  title: string | null
  status: SessionStatus
  cwd: string | null
  branch: string | null
  models: string[]
  primaryModel: string | null
  startedAt: number | null
  endedAt: number | null
  wallMs: number
  activeMs: number
  requestCount: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  totalTokens: number
  cacheHitRate: number | null
  peakContextUsed: number | null
  contextWindow: number | null
  peakContextPct: number | null
  contextCurve: SessionContextPoint[]
  parentSessionId: string | null
  childSessionIds: string[]
  confidence: LinkConfidence
  linkSource: DispatchNode['linkSource'] | 'session_only'
  dispatchId: string | null
  taskId: string | null
  runId: string | null
}

export interface SessionsListResponse {
  generatedAt: number
  items: SessionSummaryDto[]
  totalMatched: number
  sort: SessionsSort
  statusCounts: Record<SessionStatus, number>
  confidenceCounts: Record<LinkConfidence, number>
}

export type ContextCategoryKey =
  | 'system_prompt'
  | 'tool_defs'
  | 'project_rules'
  | 'skills'
  | 'tool_io'
  | 'conversation'
  | 'reasoning'

export interface ContextSubItemDto {
  key: string
  label: string
  tokens: number
  sharePct: number
  detail: string | null
  isMcp: boolean
}

export interface ContextCategoryDto {
  key: ContextCategoryKey
  label: string
  tokens: number
  sharePct: number
  detail: string | null
  children: ContextSubItemDto[]
}

export interface ContextToolUsageDto {
  name: string
  calls: number
  tokens: number
  sharePct: number
  isMcp: boolean
}

export interface SessionContextBreakdownResponse {
  sessionId: string
  provider: AgentProvider
  generatedAt: number
  referenceContextUsed: number | null
  peakContextUsed: number | null
  firstContextUsed: number | null
  contextWindow: number | null
  usedPct: number | null
  totalEstimatedTokens: number
  calibrationMode: 'anchored_to_reported_ctx' | 'char_estimate_only'
  compactionCount: number
  initialOverheadTokens: number
  initialOverheadPct: number | null
  toolOutputSharePct: number | null
  cacheHitRate: number | null
  categories: ContextCategoryDto[]
  topTools: ContextToolUsageDto[]
  loadedSkills: string[]
  toolDefCount: number | null
  note: string
}

declare module 'orca' {
  interface PluginRequests {
    'insight.overview': { input: OverviewQuery | undefined; output: OverviewResponse }
    'insight.refresh': { input: { force?: boolean } | undefined; output: RefreshResult }
    'insight.status': { output: StatusResponse }
    'insight.runs': { input: { limit?: number; force?: boolean; scope?: OverviewScope } | undefined; output: RunsListResponse }
    'insight.syncWorkspace': { input: SyncWorkspaceInput | undefined; output: SyncWorkspaceResponse }
    'insight.runGraph': {
      input: {
        runId: string
        confidence?: LinkConfidence | 'all'
        confidences?: LinkConfidence[]
        presetMode?: PresetMode
        force?: boolean
      }
      output: RunGraphResponse
    }
    'insight.requests': { input: RequestsQuery | undefined; output: RequestsPageResponse }
    'insight.sessions': { input: SessionsQuery | undefined; output: SessionsListResponse }
    'insight.sessionContext': {
      input: { sessionId: string; provider?: AgentProvider }
      output: SessionContextBreakdownResponse
    }
    'insight.worktreeSpace': { input: WorktreeSpaceQuery | undefined; output: WorktreeSpaceResponse }
  }
  interface PluginPanelEvents {
    'insight.updated': InsightUpdatedEvent
  }
}
