/**
 * Shared panel <-> worker contract, declared once via `declare module 'orca'`.
 */
import type { AgentProvider, DispatchNode, DurationKind, LinkConfidence, RelationEdge, SemanticMeta, SessionStatus } from './domain/model'
import type { PricingMatchKind, PricingSource } from './domain/pricing'
export type { SessionStatus, PricingMatchKind, PricingSource }

export type OverviewScope = 'workspace' | 'project' | 'all'
export type DateRangePreset = 'today' | '24h' | 'yesterday' | '7d' | '30d' | 'all'
export type RankingDimension = 'agent' | 'model' | 'worktree' | 'session'

export interface ProjectOptionDto {
  id: string
  name: string
  kind: 'git' | 'folder' | 'other'
  path: string | null
  hidden: boolean
  workspaceCount: number
  activeCount: number
}

export interface WorkspaceCatalogItemDto {
  id: string
  projectId: string
  projectName: string
  name: string
  kind: 'worktree' | 'folder' | 'discovered'
  path: string
  branch: string | null
  isActive: boolean
  statusState: 'working' | 'permission' | 'done' | 'active' | 'inactive' | null
  terminalCount: number
  lastActivityAt: number | null
}

export interface CatalogResponse {
  generatedAt: number
  activeProjectId: string | null
  activeWorkspacePath: string | null
  activeWorkspaceName: string | null
  activeWorkspaceBranch: string | null
  projects: ProjectOptionDto[]
  workspaces: WorkspaceCatalogItemDto[]
}

export interface TokenActivityBucketDto {
  key: string
  startMs: number
  endMs: number
  label: string
  dayIndex?: number
  hour?: number
  weekday?: number
  weekIndex?: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  totalTokens: number
  requests: number
  estimatedCostUsd: number | null
  level: 0 | 1 | 2 | 3 | 4
}

export interface TokenActivityQuery {
  scope?: OverviewScope
  projectId?: string | null
  workspacePath?: string | null
  agent?: AgentProvider | 'all'
  agents?: AgentProvider[]
  model?: string | null
  worktree?: string | null
  sessionId?: string | null
  range: DateRangePreset
  tzOffsetMin?: number
}

export interface TokenActivityResponse {
  generatedAt: number
  range: DateRangePreset
  sinceMs: number
  untilMs: number
  heatmapGranularity: 'hour' | 'day_hour' | 'day'
  barGranularity: 'hour' | 'day' | 'week'
  heatmapBuckets: TokenActivityBucketDto[]
  barBuckets: TokenActivityBucketDto[]
  totalTokens: number
  peakBucketTokens: number
  peakBarTokens: number
  activeBuckets: number
  totalRequests: number
  estimatedCostUsd: number | null
  expandingHistory: boolean
  indexedDays: number
}

export interface OverviewQuery {
  scope?: OverviewScope
  projectId?: string | null
  workspacePath?: string | null
  dateRange?: DateRangePreset
  tzOffsetMin?: number
  activityRange?: DateRangePreset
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
  /** Legacy aliases aligned with idle-excluded turn timing. */
  wallMs: number
  activeMs: number
  waitMs: number
  /** Turn execution breakdown (inter-turn idle excluded). */
  turnTotalMs: number
  llmMs: number
  toolMs: number
  inTurnWaitMs: number
  idleMs: number
  turnCount: number
  /** Multi-agent parallelism metrics from active execution interval union. */
  agentWorkMs: number
  effectiveWallMs: number
  parallelismRatio: number | null
  timeSavedMs: number
  maxConcurrency: number
  /** Unified API cost estimation (USD, null when no requests match pricing). */
  estimatedCostUsd: number | null
  inputCostUsd: number
  cacheReadCostUsd: number
  cacheWriteCostUsd: number
  outputCostUsd: number
  costCoveragePct: number | null
  unmatchedModelCount: number
  unmatchedModels: string[]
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
  estimatedCostUsd: number | null
  activeMs: number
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
  status: SessionStatus
  lastActivityAt: number
  model: string | null
  branch: string | null
}

export interface SkillInvocationStatDto {
  name: string
  calls: number
  sessions: number
  sharePct: number
  lastUsedAt: number | null
}

export interface McpToolStatDto {
  key: string
  server: string
  tool: string
  calls: number
  errors: number
  sessions: number
  sharePct: number
  lastUsedAt: number | null
}

export interface McpServerStatDto {
  server: string
  calls: number
  errors: number
  sessions: number
  toolCount: number
  sharePct: number
  lastUsedAt: number | null
  tools: McpToolStatDto[]
}

export interface OverviewInvocationsDto {
  totalSkillCalls: number
  uniqueSkills: number
  totalMcpCalls: number
  totalMcpErrors: number
  uniqueMcpServers: number
  uniqueMcpTools: number
  skills: SkillInvocationStatDto[]
  mcpServers: McpServerStatDto[]
  mcpTools: McpToolStatDto[]
}

export interface OverviewResponse {
  generatedAt: number
  scope: OverviewScope
  historyDays: number
  activeProjectId?: string | null
  selectedProjectId?: string | null
  selectedWorkspacePath?: string | null
  dateRange?: DateRangePreset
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
  activity?: TokenActivityResponse
  invocations?: OverviewInvocationsDto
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
  pluginDir?: string | null
}

export interface InsightUpdatedEvent {
  reason: 'scan' | 'workspace' | 'settings' | 'space' | 'watch' | 'agent' | 'links'
  timestamp: number
  statusBarText: string
  revision?: number
  requestsChanged?: boolean
}

// ---------- Phase 2: Orchestration Tree & Timeline DTOs ----------

export type TreeNodeKind = 'run' | 'task' | 'dispatch' | 'subagent'
export type RunSource = 'orca' | 'session'
export type NodeLiveState = 'working' | 'waiting' | 'parked' | 'done' | 'error'

export interface RunFlowEventDto {
  id: string
  ts: number
  fromNodeId: string
  toNodeId: string
  fromLabel: string
  toLabel: string
  kind: 'handoff' | 'message' | 'spawn' | 'retry' | 'rework'
  isDone?: boolean
  summary: string
}

export interface RunSummary {
  runId: string
  source?: RunSource
  provider?: AgentProvider
  objective: string
  startedAt: number | null
  endedAt: number | null
  workerCount: number
  subagentCount?: number
  exactCount: number
  inferredCount: number
  unlinkedCount: number
  failedPreflightCount?: number
  isActive?: boolean
  workspacePaths: string[]
  meta?: SemanticMeta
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
  activeProjectId?: string | null
  activeWorkspacePath: string | null
  activeWorkspaceName: string | null
  activeWorkspaceBranch: string | null
  changed: boolean
}

export type SessionLinkState =
  | 'linked_exact'
  | 'linked_inferred'
  | 'checked_unmatched'
  | 'standalone_session'
  | 'unresolved_source_unavailable'
  | 'not_resolved'

export interface LinkCoverageDto {
  unit: 'session' | 'dispatch'
  checkedScope: 'all_runs' | 'scoped_runs' | 'single_run' | 'session_only' | 'none'
  orcaSourceStatus: 'available' | 'partial' | 'unavailable'
  liveBindingsIncluded: boolean
  liveOnlyCount: number
  runsChecked: number
  stateCounts: {
    linkedExact: number
    linkedInferred: number
    checkedUnmatched: number
    failedPreflight?: number
    standaloneSession: number
    unresolvedSourceUnavailable: number
    notResolved: number
  }
  notes: string[]
}

export type IdentityLinkStatus = 'bound_exact' | 'inferred' | 'ambiguous' | 'unlinked' | 'missing' | 'failed_preflight'

export interface LinkEvidenceDto {
  identityEvidence: {
    status: IdentityLinkStatus
    confidence: LinkConfidence
    linkSource: DispatchNode['linkSource'] | 'derived'
    reason: string
    missingReason: string | null
    candidateCount: number
    conflictCandidates?: string[]
  }
}

export interface CoordinatorLinkDto {
  status: IdentityLinkStatus
  confidence: LinkConfidence
  linkSource: DispatchNode['linkSource'] | 'derived'
  sessionId: string | null
  handle: string | null
  provider: AgentProvider | null
  reason: string
  missingReason: string | null
  candidateCount: number
  conflictCandidates?: string[]
  currentContextUsed?: number | null
  peakContextUsed?: number | null
  contextWindow?: number | null
  usedPct?: number | null
  compactionCount?: number | null
  consecutiveToolErrorMax?: number | null
}

export type UsageAttributionStatus =
  | 'attributed'
  | 'shared_session_rolled_up'
  | 'zero_requests'
  | 'unlinked_no_session'
  | 'failed_preflight'
  | 'pricing_unavailable'

export type PricingCoverageStatus = 'full' | 'partial' | 'unavailable' | 'not_applicable'

export interface UsageAttributionDto {
  status: UsageAttributionStatus
  attributedToNodeId: string | null
  scope: 'dispatch_slice' | 'whole_session' | 'none'
  sessionTotalTokens: number | null
  sessionRequestCount: number | null
  pricingStatus: PricingCoverageStatus
}

export interface WaitBreakdownDto {
  humanGateMs: number
  workerWaitMs: number
  unionWaitMs: number
  overlappingWaitMs: number
  openGateCount: number
  criticalPathKnown: boolean
}

export type CostAllocationBasis =
  | 'time_window_estimated'
  | 'whole_session_fallback'
  | 'none'

export interface AllocationBucketDto {
  requestCount: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  totalTokens: number
  estimatedCostUsd: number | null
  matchedCostRequests: number
  costCoveragePct: number | null
  exactRequests: number
  windowEstimatedRequests: number
}

export interface RetroAllocationSummaryDto {
  basis: CostAllocationBasis
  subjectBucket: AllocationBucketDto
  unallocatedTokens: number
  unallocatedRequests: number
  unallocatedCostUsd: number | null
  otherActivityTokens: number
  otherActivityRequests: number
  otherActivityCostUsd: number | null
  sharedSessionsCount: number
  overlappingRunsCount: number
  note: string | null
}

export interface FailureSummaryDto {
  preflightReason:
    | 'failed_preflight'
    | 'preamble_not_delivered'
    | 'setup_failed'
    | 'worker_stopped_before_start'
    | null
  lastFailure: string | null
  terminationReason: string | null
  lastError: string | null
}

export interface TreeNodeDto {
  id: string
  parentId: string | null
  kind: TreeNodeKind
  title: string
  subtitle?: string
  status: string
  failedPreflight?: boolean
  failureSummary?: FailureSummaryDto
  provider?: AgentProvider
  model?: string
  confidence: LinkConfidence
  linkSource: DispatchNode['linkSource'] | 'derived'
  reworkCount: number
  chainDepth?: number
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
  idleMs?: number
  rawSpanMs?: number
  tokens: number
  requestCount: number
  sessionId: string | null
  workspacePath: string | null
  waitingOnHuman: string | null
  liveState?: NodeLiveState
  currentAction?: string | null
  lastActiveAt?: number | null
  meta?: SemanticMeta
  linkEvidence?: LinkEvidenceDto
  usageAttribution?: UsageAttributionDto
  currentContextUsed?: number | null
  peakContextUsed?: number | null
  contextWindow?: number | null
  usedPct?: number | null
  compactionCount?: number | null
  consecutiveToolErrorMax?: number | null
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
  chainDepth?: number
  isFollowUp: boolean
  isRetry: boolean
  startedAt: number | null
  endedAt: number | null
  wallMs: number
  activeMs: number
  waitMs: number
  idleMs?: number
  rawSpanMs?: number
  tokens: number
  segments: TimelineSegment[]
  deps: string[]
  followUpOf: string | null
  retryOf: string | null
  depth?: number
  parentLaneId?: string | null
  meta?: SemanticMeta
  usageAttribution?: UsageAttributionDto
}

export interface GateDto {
  id: string
  taskId: string | null
  status: string
  title: string
  createdAt: number | null
  resolvedAt: number | null
  openDurationMs?: number | null
  isOpen?: boolean
}

export type RetroSubjectType = 'run' | 'session' | 'scope'
export type RetroDetailLevel = 'compact' | 'full'
export type RetroOutputFormat = 'json' | 'markdown'
export type RetroFindingSeverity = 'critical' | 'warn' | 'info'
export type RetroFindingDimension =
  | 'cost_cache'
  | 'time_parallelism'
  | 'context_health'
  | 'rework_errors'
  | 'output_roi'
export type RetroBreakdownKey =
  | 'bottlenecks'
  | 'byAgent'
  | 'byModel'
  | 'topSessions'
  | 'roleModelMatrix'
  | 'byRole'
  | 'byStage'
  | 'byWorkItem'
  | 'byGroup'
export type RetroAttributionKind =
  | 'exact_worktree'
  | 'worktree_window'
  | 'uncommitted_only'
  | 'unavailable'

export interface RetroEvidenceRef {
  kind: 'run' | 'task' | 'dispatch' | 'session' | 'request' | 'gate' | 'worktree'
  id: string
  label: string
  sessionId: string | null
  runId: string | null
  nodeId: string | null
}

export interface RetroFindingDto {
  id: string
  dimension: RetroFindingDimension
  severity: RetroFindingSeverity
  title: string
  detail: string
  impactText: string
  metricValue: number | null
  thresholdValue: number | null
  suggestion: string
  evidence: RetroEvidenceRef[]
}

export interface RetroBreakdownRowDto {
  key: string
  label: string
  sublabel: string | null
  provider: AgentProvider | null
  nodeId: string | null
  sessionId: string | null
  count: number
  dispatches: number
  reworkCount: number
  tokens: number
  estimatedCostUsd: number | null
  activeMs: number
  wallMs: number
  waitMs: number
  sharePct: number
}

export interface RetroCodeOutputDto {
  attribution: RetroAttributionKind
  workspacesChecked: number
  commitsCount: number
  filesChanged: number
  insertions: number
  deletions: number
  untrackedFiles: number
  includesUncommitted: boolean
  changeBreakdown: ChangeCategoryStatsDto[]
  costPer100LinesUsd: number | null
  tokensPer100Lines: number | null
  note: string | null
  committed?: {
    commitsCount: number
    filesChanged: number
    insertions: number
    deletions: number
  }
  uncommitted?: {
    filesChanged: number
    insertions: number
    deletions: number
    untrackedFiles: number
  }
  diffMode?: 'cumulative_commits_plus_working_tree' | 'working_tree_only' | 'unavailable'
  deduplicatedCommits?: number
}

export interface RetroContextSampleDto {
  sessionId: string
  provider: AgentProvider
  title: string
  peakContextUsed: number | null
  contextWindow: number | null
  usedPct: number | null
  compactionCount: number
  initialOverheadTokens: number
  initialOverheadPct: number | null
  toolOutputSharePct: number | null
  cacheHitRate: number | null
  topTools: ContextToolUsageDto[]
  loadedSkills: string[]
}

export interface RetroFactsDto {
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  totalTokens: number
  cacheHitRate: number | null
  estimatedCostUsd: number | null
  costCoveragePct: number | null
  unmatchedModelCount: number
  unmatchedModels: string[]
  wallMs: number
  activeMs: number
  waitMs: number
  llmMs: number
  toolMs: number
  inTurnWaitMs: number
  idleMs: number
  waitRatioPct: number | null
  turnCount: number
  agentWorkMs: number
  effectiveWallMs: number
  parallelismRatio: number | null
  timeSavedMs: number
  maxConcurrency: number
  sessionCount: number
  requestCount: number
  taskCount: number
  dispatchCount: number
  subagentCount: number
  gateCount: number
  followUpCount: number
  retryCount: number
  reworkTotal: number
  maxChainDepth?: number
  pricingStatus?: PricingCoverageStatus
  waitBreakdown?: WaitBreakdownDto
  allocation?: RetroAllocationSummaryDto
  errorSessionCount: number
  abortedCount: number
  toolErrorCount: number
  consecutiveToolErrorMax: number
  compactionCount: number
  peakContextUsed: number | null
  peakContextPct: number | null
}

export interface RetroSubjectDto {
  type: RetroSubjectType
  id: string
  label: string
  subtitle: string | null
  startedAt: number | null
  endedAt: number | null
  scope: OverviewScope | null
  dateRange: DateRangePreset | null
  workspacePaths: string[]
  linkCounts: {
    exact: number
    inferred: number
    unlinked: number
    failedPreflight?: number
  }
  linkUnit?: 'session' | 'dispatch'
  linkCoverage?: LinkCoverageDto
  allocationBasis?: CostAllocationBasis
  coordinatorLink?: CoordinatorLinkDto
  coordinatorLinks?: CoordinatorLinkDto[]
  confidenceNote: string | null
}

export interface RetroBreakdownsDto {
  bottlenecks: RetroBreakdownRowDto[]
  byAgent: RetroBreakdownRowDto[]
  byModel: RetroBreakdownRowDto[]
  topSessions: RetroBreakdownRowDto[]
  byRole: RetroBreakdownRowDto[]
  byStage: RetroBreakdownRowDto[]
  byWorkItem: RetroBreakdownRowDto[]
  byGroup: RetroBreakdownRowDto[]
  roleModelMatrix: RetroBreakdownRowDto[]
}

export interface RetroReportDto {
  generatedAt: number
  locale: 'zh' | 'en'
  detail: RetroDetailLevel
  subject: RetroSubjectDto
  facts: RetroFactsDto
  findings: RetroFindingDto[]
  availableDimensions: RetroBreakdownKey[]
  breakdowns: RetroBreakdownsDto
  codeOutput: RetroCodeOutputDto
  contextSamples: RetroContextSampleDto[]
  eventGraphSummary?: EventGraphSummaryDto
  warnings: string[]
  markdown?: string
}

export interface RetroQuery {
  subjectType?: RetroSubjectType
  runId?: string | null
  sessionId?: string | null
  scope?: OverviewScope
  projectId?: string | null
  workspacePath?: string | null
  extraRepoPaths?: string[]
  dateRange?: DateRangePreset
  tzOffsetMin?: number
  days?: number
  agents?: AgentProvider[]
  confidences?: LinkConfidence[]
  detail?: RetroDetailLevel
  includeMarkdown?: boolean
  includeAgentPrompt?: boolean
  locale?: 'zh' | 'en'
  force?: boolean
}

export interface RunGraphResponse {
  generatedAt: number
  run: {
    runId: string
    source?: RunSource
    provider?: AgentProvider
    objective: string
    startedAt: number | null
    endedAt: number | null
    isActive?: boolean
    coordinatorHandle: string | null
    meta?: SemanticMeta
    coordinatorLink?: CoordinatorLinkDto
    coordinatorLinks?: CoordinatorLinkDto[]
  }
  summary: {
    taskCount: number
    dispatchCount: number
    subagentCount: number
    exactCount: number
    inferredCount: number
    unlinkedCount: number
    failedPreflightCount?: number
    followUpCount: number
    retryCount: number
    maxChainDepth?: number
    gateCount: number
    tokens: number
    wallMs: number
    activeMs: number
    waitMs: number
    idleMs?: number
    rawSpanMs?: number
    waitBreakdown?: WaitBreakdownDto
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
  flowEvents?: RunFlowEventDto[]
  liveSummary?: {
    working: number
    waiting: number
    parked: number
    done: number
    error: number
  }
  eventGraph?: EventGraphDto
  roleBoard?: RoleBoardDto
}

// ---------- Event Flow Graph DTOs (Single Source of Truth) ----------

export type EventStrength = 'causal' | 'inferred'
export type EventSource = 'agy_v7' | 'codex_v7' | 'pi_v7' | 'orca_cli' | 'orca_inbox' | 'derived'

export type EventNodeKind =
  | 'milestone'
  | 'fork'
  | 'join'
  | 'span'
  | 'error_pulse'
  | 'wait_gap'
  | 'handoff'

export interface SuspiciousFlag {
  ruleId:
    | 'rework_errors.tool_error_streak'
    | 'rework_errors.ping_pong_loop'
    | 'context_health.compaction_or_cache_cliff'
    | 'time_parallelism.wait_or_preflight_block'
  severity: 'critical' | 'warn' | 'info'
  threshold: string
  observed: string
  reason: string
}

export interface EventL2Entry {
  ts: number
  msg: string
  durationMs: number | null
  level: 'ok' | 'err' | 'info'
}

export interface EventNodeDto {
  id: string
  ts: number
  durationMs: number
  kind: EventNodeKind
  source: EventSource
  confidence: 'exact' | 'inferred'
  title: string
  action: string | null
  agent: string | null
  provider: 'codex' | 'pi' | 'agy' | null
  model: string | null
  tokens: number | null
  contextPct: number | null
  timingSplit: { llmMs: number; toolMs: number; waitMs: number }
  linkedNodeId: string | null
  loopId: string | null
  roundLabel: string | null
  suspiciousFlags: SuspiciousFlag[]
  l2Evidence: EventL2Entry[]
  estimatedCostUsd?: number | null
  cacheHitRate?: number | null
  requestCount?: number | null
  turnCount?: number | null
  branch?: string | null
  toolErrorCount?: number | null
  compactionCount?: number | null
  humanGateMs?: number | null
  inputTokens?: number | null
  cacheReadTokens?: number | null
  cacheWriteTokens?: number | null
  outputTokens?: number | null
  reasoningTokens?: number | null
  skillsSummary?: string | null
  mcpCalls?: number | null
  mcpErrors?: number | null
}

export interface EventEdgeDto {
  id: string
  from: string
  to: string
  strength: EventStrength
  kind: 'fork' | 'join' | 'dep' | 'inbox' | 'follow_up' | 'retry' | 'heuristic'
  label: string | null
  loopId: string | null
}

export interface LoopClusterDto {
  id: string
  kind: 'internal_error_streak' | 'cross_agent_rework'
  nodeIds: string[]
  rounds: number
  durationMs: number
  tokens: number
  hasInferredEdge: boolean
  summary: string
}

export interface CriticalPathSummaryDto {
  nodeIds: string[]
  edgeIds: string[]
  totalDurationMs: number
  sharePct: number | null
  hasInferredSegments: boolean
}

export interface EventGraphDto {
  subjectId: string
  nodes: EventNodeDto[]
  edges: EventEdgeDto[]
  loops: LoopClusterDto[]
  criticalPath: CriticalPathSummaryDto
  topIssues: Array<{ nodeId: string; loopId: string | null; kind: 'wait' | 'loop' | 'error' | 'cache'; label: string }>
  coverage: { inboxAvailable: boolean; hasLegacyV6Files: boolean; truncated: boolean }
}

export interface EventGraphSummaryDto {
  subjectId: string
  nodeCount: number
  edgeCount: number
  loopCount: number
  flaggedNodeCount: number
  criticalPath: CriticalPathSummaryDto
  topIssues: EventGraphDto['topIssues']
  coverage: EventGraphDto['coverage']
}

// ---------- Role-Centric Live Swarm Board DTOs ----------

export type RoleBoardEdgeKind = 'dispatch' | 'handoff' | 'message' | 'rework' | 'retry' | 'subagent'

export interface RoleBoardInstanceDto {
  terminalId: string | null
  nodeId: string
  kind: TreeNodeKind
  title: string
  status: string
  liveState: NodeLiveState
  currentAction: string | null
  waitingOnHuman: string | null
  provider: AgentProvider | null
  model: string | null
  sessionId: string | null
  workspacePath: string | null
  round: number | null
  workItem: string | null
  group: string | null
  reworkCount: number
  isRetry: boolean
  isFollowUp: boolean
  failedPreflight: boolean
  confidence: LinkConfidence
  startedAt: number | null
  endedAt: number | null
  lastActiveAt: number | null
  wallMs: number
  activeMs: number
  waitMs: number
  tokens: number
  requestCount: number
  usedPct: number | null
}

export interface RoleBoardNodeDto {
  roleId: string
  label: string
  isHub: boolean
  isFallbackWorker: boolean
  liveState: NodeLiveState
  stateCounts: {
    working: number
    waiting: number
    parked: number
    done: number
    error: number
  }
  instanceCount: number
  activeCount: number
  failedCount: number
  openGateCount: number
  humanWaitText: string | null
  currentAction: string | null
  primaryProvider: AgentProvider | null
  primaryModel: string | null
  models: string[]
  startedAt: number | null
  endedAt: number | null
  lastActiveAt: number | null
  activeSinceMs: number | null
  totalWallMs: number
  totalActiveMs: number
  totalWaitMs: number
  totalTokens: number
  totalRequests: number
  maxUsedPct: number | null
  reworkTotal: number
  sessionIds: string[]
  instances: RoleBoardInstanceDto[]
}

export interface RoleBoardFeedItemDto {
  id: string
  ts: number
  fromRoleId: string
  toRoleId: string
  fromLabel: string
  toLabel: string
  kind: RoleBoardEdgeKind
  strength: 'exact' | 'inferred'
  isDone: boolean
  isActive: boolean
  summary: string
  fromNodeId: string | null
  toNodeId: string | null
}

export interface RoleBoardEdgeDto {
  id: string
  fromRoleId: string
  toRoleId: string
  kind: RoleBoardEdgeKind
  strength: 'exact' | 'inferred'
  count: number
  reworkCount: number
  isActive: boolean
  hasDone: boolean
  latestAt: number
  latestSummary: string | null
  events: RoleBoardFeedItemDto[]
}

export interface RoleBoardDto {
  subjectId: string
  isLive: boolean
  generatedAt: number
  hubRoleId: string
  nodes: RoleBoardNodeDto[]
  edges: RoleBoardEdgeDto[]
  feed: RoleBoardFeedItemDto[]
  summary: {
    roleCount: number
    instanceCount: number
    working: number
    waiting: number
    parked: number
    done: number
    error: number
    openGates: number
  }
}

export interface RunDetailCompactDispatchDto {
  nodeId: string
  dispatchId: string
  taskId: string | null
  taskTitle: string
  provider: AgentProvider | null
  model: string | null
  status: string
  failedPreflight?: boolean
  failureSummary?: FailureSummaryDto
  liveState: NodeLiveState | null
  sessionId: string | null
  confidence: LinkConfidence
  linkSource: DispatchNode['linkSource'] | 'derived'
  isFollowUp: boolean
  isRetry: boolean
  followUpOf: string | null
  retryOf: string | null
  chainDepth: number
  tokens: number
  requestCount: number
  wallMs: number
  activeMs: number
  waitMs: number
  startedAt: number | null
  endedAt: number | null
  waitingOnHuman: string | null
  currentContextUsed: number | null
  peakContextUsed: number | null
  contextWindow: number | null
  usedPct: number | null
  compactionCount: number | null
  consecutiveToolErrorMax: number | null
  meta?: SemanticMeta
  linkEvidence?: LinkEvidenceDto
  usageAttribution?: UsageAttributionDto
}

export interface RunDetailResponse {
  generatedAt: number
  sampledAt: number
  detail: 'compact' | 'full'
  run: RunGraphResponse['run']
  summary: RunGraphResponse['summary']
  coverage: LinkCoverageDto
  dispatches?: RunDetailCompactDispatchDto[]
  gates?: GateDto[]
  liveSummary?: RunGraphResponse['liveSummary']
  recentFlowEvents?: RunFlowEventDto[]
  warnings: string[]
  codeOutput?: RetroCodeOutputDto
  tree?: TreeNodeDto
  timeline?: RunGraphResponse['timeline']
  edges?: RelationEdge[]
  eventGraphSummary?: EventGraphSummaryDto
  eventGraph?: EventGraphDto
  roleBoard?: RoleBoardDto
}

// ---------- Phase 3: Per-Request Detail & On-Demand Worktree Space DTOs ----------

export type RequestsSort = 'time_desc' | 'tokens_desc' | 'cost_desc' | 'duration_desc' | 'context_spike'

export interface RequestsQuery {
  scope?: OverviewScope
  projectId?: string | null
  workspacePath?: string | null
  dateRange?: DateRangePreset
  tzOffsetMin?: number
  days?: number
  agent?: AgentProvider | 'all'
  agents?: AgentProvider[]
  model?: string | null
  worktree?: string | null
  sessionId?: string | null
  sessionIds?: string[]
  sort?: RequestsSort
  cursor?: string | null
  offset?: number | null
  knownRevision?: number | null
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
  estimatedCostUsd: number | null
  costMatchKind: PricingMatchKind
  costMatchedModel: string | null
  reportedCostUsd: number | null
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
  revision: number
  unchanged: boolean
  mode: 'full' | 'delta'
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

export type ChangeCategoryKey = 'source' | 'test' | 'doc'

export interface ChangeCategoryStatsDto {
  key: ChangeCategoryKey
  files: number
  insertions: number
  deletions: number
  lines: number
  sharePct: number
}

export interface ChangeSpaceNodeDto {
  name: string
  relPath: string
  files: number
  insertions: number
  deletions: number
  lines: number
  sharePct: number
  kind: 'dir' | 'file' | 'other'
  category: ChangeCategoryKey | 'mixed'
  untracked: boolean
  children: ChangeSpaceNodeDto[]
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
  changeBreakdown: ChangeCategoryStatsDto[]
  changeTree: ChangeSpaceNodeDto[]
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

export type SessionsSort = 'time_desc' | 'tokens_desc' | 'cost_desc' | 'context_peak' | 'requests_desc'

export interface SessionsQuery {
  scope?: OverviewScope
  projectId?: string | null
  workspacePath?: string | null
  dateRange?: DateRangePreset
  tzOffsetMin?: number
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
  turnTotalMs: number
  llmMs: number
  toolMs: number
  inTurnWaitMs: number
  turnCount: number
  requestCount: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  totalTokens: number
  estimatedCostUsd: number | null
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
  agentRole: string | null
  toolErrorCount: number
  consecutiveToolErrorMax: number
  compactionCount: number
  abortedCount: number
  errorCount: number
  reworkCount: number
  followUpCount?: number
  retryCount: number
  maxChainDepth?: number
  linkState?: SessionLinkState
  linkRunIds?: string[]
  linkReason?: string | null
}

export interface SessionsListResponse {
  generatedAt: number
  items: SessionSummaryDto[]
  totalMatched: number
  sort: SessionsSort
  statusCounts: Record<SessionStatus, number>
  confidenceCounts: Record<LinkConfidence, number>
  linkCoverage?: LinkCoverageDto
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
  sampledAt?: number
  referenceContextUsed: number | null
  currentContextUsed?: number | null
  peakContextUsed: number | null
  firstContextUsed: number | null
  cumulativeInputTokens?: number
  preCompactionPeak?: number | null
  postCompactionLatest?: number | null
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
  topToolsTruncated?: boolean
  totalToolsObserved?: number
  loadedSkills: string[]
  toolDefCount: number | null
  signalCoverage?: {
    toolErrorsSupported: boolean
    note: string | null
  }
  note: string
}

export interface PricingModelRowDto {
  model: string
  provider: AgentProvider
  requests: number
  tokens: number
  estimatedCostUsd: number | null
  matchKind: PricingMatchKind
  matchedKey: string | null
  source: PricingSource | null
  inputRate: number | null
  outputRate: number | null
  cacheReadRate: number | null
  cacheWriteRate: number | null
  hasOverride: boolean
}

export interface PricingStatusResponse {
  generatedAt: number
  autoSync: boolean
  sources: string[]
  syncedAt: number | null
  entryCount: number
  lastError: string | null
  syncing: boolean
  overridesJson: string
  overridesError: string | null
  detectedModels: PricingModelRowDto[]
  unmatchedCount: number
}

export type StorageCleanupMode = 'all' | 'older_than_7d' | 'older_than_30d' | 'missing_workspaces'

export interface StorageStatsResponse {
  generatedAt: number
  globalStorageEnabled: boolean
  cleanupOnRemove: boolean
  dataDir: string | null
  totalBytes: number
  archiveBytes: number
  registryBytes: number
  cacheBytes: number
  archivedSessions: number
  archivedRequests: number
  missingWorkspaceCount: number
  missingWorkspaceSessions: number
  registeredProjects: number
  registeredWorkspaces: number
  minRetainedTs: number | null
}

export interface StorageCleanupResult {
  mode: StorageCleanupMode
  removedSessions: number
  removedWorkspaces: number
  freedBytes: number
  stats: StorageStatsResponse
}

export interface WebServerInfoResponse {
  running: boolean
  url: string | null
  port: number | null
  startedAt: number | null
  mode: 'worker' | 'cli'
  openedIn?: 'orca' | 'external' | 'none'
  openError?: string | null
}

export interface PageSync {
  tab?: 'overview' | 'sessions' | 'flow' | 'requests' | 'settings'
  workspacePath?: string | null
  projectId?: string | null
  rangeKey?: string | null
}

export interface FocusTargetInput {
  terminalId?: string | null
  sessionId?: string | null
  workspacePath?: string | null
}

export interface FocusTargetResponse {
  ok: boolean
  mode: 'terminal' | 'workspace' | 'none'
  terminalId?: string | null
  workspaceId?: string | null
  fallbackFromTerminal?: boolean
  reason?: string | null
}

export interface PanelInfoResponse {
  capabilities: { canFocusTerminal: boolean; canOpenWorkspace: boolean }
  initialSync?: PageSync | null
  panelId: string
  placement: 'sidebar' | 'page'
}

export interface OpenPageResponse {
  opened: boolean
  pluginKey: string | null
  panelId: string
  error?: string | null
}

declare module 'orca' {
  interface PluginRequests {
    'insight.overview': { input: OverviewQuery | undefined; output: OverviewResponse }
    'insight.catalog': { input: { force?: boolean } | undefined; output: CatalogResponse }
    'insight.tokenActivity': { input: TokenActivityQuery | undefined; output: TokenActivityResponse }
    'insight.storage': { output: StorageStatsResponse }
    'insight.cleanupStorage': { input: { mode: StorageCleanupMode }; output: StorageCleanupResult }
    'insight.refresh': { input: { force?: boolean } | undefined; output: RefreshResult }
    'insight.status': { output: StatusResponse }
    'insight.pricing': { output: PricingStatusResponse }
    'insight.refreshPricing': { input: { force?: boolean } | undefined; output: PricingStatusResponse }
    'insight.panelInfo': { output: PanelInfoResponse }
    'insight.openPage': {
      input: { panelId?: string; sync?: Omit<PageSync, 'tab'> & { tab?: string } } | undefined
      output: OpenPageResponse
    }
    'insight.focusTarget': { input: FocusTargetInput; output: FocusTargetResponse }
    'insight.openWeb': {
      input: { open?: boolean; target?: 'orca' | 'external' | 'none'; worktree?: string | null } | undefined
      output: WebServerInfoResponse
    }
    'insight.webStatus': { output: WebServerInfoResponse }
    'insight.runs': {
      input:
        | {
            limit?: number
            force?: boolean
            scope?: OverviewScope
            projectId?: string | null
            workspacePath?: string | null
            dateRange?: DateRangePreset
            tzOffsetMin?: number
          }
        | undefined
      output: RunsListResponse
    }
    'insight.syncWorkspace': { input: SyncWorkspaceInput | undefined; output: SyncWorkspaceResponse }
    'insight.runGraph': {
      input: {
        runId: string
        confidence?: LinkConfidence | 'all'
        confidences?: LinkConfidence[]
        force?: boolean
      }
      output: RunGraphResponse
    }
    'insight.retro': {
      input: RetroQuery | undefined
      output: RetroReportDto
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
    'insight.pageSync': PageSync
    'insight.updated': InsightUpdatedEvent
  }
}
