/**
 * Core domain entities for Orca Insighter (MVP: Codex / Pi / Agy).
 * Reserved post-MVP providers ('claude' | 'opencode') stay outside the active union
 * so all MVP code paths remain strictly typed and exhaustive.
 */

export type AgentProvider = 'codex' | 'pi' | 'agy';
export type LinkConfidence = 'exact' | 'inferred' | 'unlinked';
export type DurationKind = 'reported' | 'step_delta' | 'wall_clock';
export type SessionStatus = 'active' | 'waiting' | 'completed' | 'error';

export interface SemanticMeta {
  source: 'meta_comment' | 'native' | 'title_fallback';
  role?: string;
  stage?: string;
  workItem?: string;
  group?: string;
  round?: number;
  tags?: string[];
}

export interface SessionSignals {
  abortedCount: number;
  errorCount: number;
  toolErrorCount: number;
  consecutiveToolErrorMax: number;
  compactionCount: number;
}

export interface RunNode {
  runId: string;
  objective: string;
  startedAt: number | null;
  endedAt: number | null;
  meta?: SemanticMeta;
}

export interface TaskNode {
  taskId: string;
  runId: string;
  parentId: string | null;
  deps: string[];
  title: string;
  status: string;
  createdAt: number;
  completedAt: number | null;
  meta?: SemanticMeta;
}

export interface DispatchNode {
  dispatchId: string;
  taskId: string;
  runId: string;
  followUpOf: string | null;
  retryOf: string | null;
  coordinatedFrom: string | null;
  terminalHandle: string | null;
  workspacePath: string | null;
  state: string;
  stage: string | null;
  liveness: string | null;
  waitingOnHuman: string | null;
  startedAt: number | null;
  endedAt: number | null;
  sessionId: string | null;
  linkSource: 'hook_prompt' | 'env_or_meta' | 'agy_sha256' | 'heuristic' | 'none';
  linkConfidence: LinkConfidence;
}

export interface AgentSession {
  provider: AgentProvider;
  sessionId: string;
  parentSessionId: string | null;
  orcaSessionId?: string | null;
  title?: string | null;
  cwd: string | null;
  branch: string | null;
  models: string[];
  contextWindow: number | null;
  peakContextUsed: number | null;
  transcriptBytes: number;
  artifactsBytes: number;
  startedAt: number | null;
  endedAt: number | null;
  lastStatus?: SessionStatus;
  agentRole?: string | null;
  subagentRoles?: Record<string, string>;
  signals?: SessionSignals;
}

export interface TurnTimingRecord {
  startedAt: number;
  endedAt: number;
  llmMs: number;
  toolMs: number;
  inTurnWaitMs: number;
  models: string[];
}

export interface RequestRecord {
  requestId: string;
  provider: AgentProvider;
  sessionId: string;
  timestamp: number;
  model: string | null;
  /** Uncached input tokens (normalized across all 3 providers). */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  /** Native provider-reported cost in USD (e.g. Pi usage.cost.total), informational only. */
  reportedCostUsd?: number | null;
  durationMs: number | null;
  durationKind: DurationKind;
  contextUsed: number | null;
  /** Sanitized short tag (tool name / stop reason / step type), never raw prose. */
  summary: string;
}

export interface RelationEdge {
  from: string;
  to: string;
  type:
    | 'contains'
    | 'parent_task'
    | 'dep'
    | 'follow_up'
    | 'coordinated_from'
    | 'session_link'
    | 'subagent';
  confidence: LinkConfidence;
}

export interface CodexTokenBaseline {
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
  total: number;
}

export interface CodexOpenTurnCarry {
  startedAt: number;
  lastEventTs: number;
  lastPhaseTs: number;
  llmIntervals: Array<{ startMs: number; endMs: number }>;
  toolIntervals: Array<{ startMs: number; endMs: number }>;
  pendingCalls: Record<string, number>;
  models: string[];
}

export interface CodexCarryState {
  currentModel: string | null;
  currentCwd: string | null;
  prevTotal: CodexTokenBaseline | null;
  lastTimestampMs: number | null;
  seq: number;
  openTasks?: number;
  lastTaskOutcome?: 'completed' | 'aborted' | null;
  explicitTitle?: string | null;
  fallbackTitle?: string | null;
  agentNickname?: string | null;
  agentRole?: string | null;
  openTurn?: CodexOpenTurnCarry | null;
  abortedCount?: number;
  errorCount?: number;
  toolErrorCount?: number;
  curToolErrorStreak?: number;
  consecutiveToolErrorMax?: number;
  explicitCompactionCount?: number;
}

export interface PiOpenTurnCarry {
  startedAt: number;
  lastEventTs: number;
  llmIntervals: Array<{ startMs: number; endMs: number }>;
  toolIntervals: Array<{ startMs: number; endMs: number }>;
  models: string[];
}

export interface PiCarryState {
  seq: number;
  lastStopReason?: string | null;
  hasExplicitName?: boolean;
  openTurn?: PiOpenTurnCarry | null;
  lastAssistantTs?: number | null;
  abortedCount?: number;
  errorCount?: number;
  toolErrorCount?: number;
  curToolErrorStreak?: number;
  consecutiveToolErrorMax?: number;
  explicitCompactionCount?: number;
}

export interface AgyOpenTurnCarry {
  startedAt: number;
  lastStepTs: number;
  phaseStartTs: number;
  pendingPhase: 'llm' | 'tool' | 'wait' | null;
  parkAfterToolResult?: boolean;
  llmMs: number;
  toolMs: number;
  inTurnWaitMs: number;
  models: string[];
}

export interface AgyCarryState {
  lastTimestampMs: number | null;
  seq: number;
  lastStepStatus?: string | null;
  openTurn?: AgyOpenTurnCarry | null;
  hasUserInput?: boolean;
  pendingSubagentRoles?: string[];
  abortedCount?: number;
  errorCount?: number;
  toolErrorCount?: number;
  curToolErrorStreak?: number;
  consecutiveToolErrorMax?: number;
}

export interface ParsedSessionFile {
  filePath: string;
  provider: AgentProvider;
  mtimeMs: number;
  size: number;
  byteOffset: number;
  session: AgentSession;
  requests: RequestRecord[];
  turns?: TurnTimingRecord[];
  parseErrors: number;
  codexCarry?: CodexCarryState;
  piCarry?: PiCarryState;
  agyCarry?: AgyCarryState;
}
