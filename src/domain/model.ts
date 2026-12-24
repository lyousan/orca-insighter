/**
 * Core domain entities for Orca Insighter (MVP: Codex / Pi / Agy).
 * Reserved post-MVP providers ('claude' | 'opencode') stay outside the active union
 * so all MVP code paths remain strictly typed and exhaustive.
 */

export type AgentProvider = 'codex' | 'pi' | 'agy';
export type LinkConfidence = 'exact' | 'inferred' | 'unlinked';
export type DurationKind = 'reported' | 'step_delta' | 'wall_clock';
export type SessionStatus = 'active' | 'waiting' | 'completed' | 'error';

export interface PresetMeta {
  presetId: string;
  role?: string;
  wave?: number | string;
  issue?: number | string;
  ticket?: number | string;
  round?: number;
  pr?: number;
}

export interface RunNode {
  runId: string;
  objective: string;
  startedAt: number | null;
  endedAt: number | null;
  presetMeta?: PresetMeta;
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
  presetMeta?: PresetMeta;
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
}

export interface PiCarryState {
  seq: number;
  lastStopReason?: string | null;
  hasExplicitName?: boolean;
}

export interface AgyCarryState {
  lastTimestampMs: number | null;
  seq: number;
  lastStepStatus?: string | null;
}

export interface ParsedSessionFile {
  filePath: string;
  provider: AgentProvider;
  mtimeMs: number;
  size: number;
  byteOffset: number;
  session: AgentSession;
  requests: RequestRecord[];
  parseErrors: number;
  codexCarry?: CodexCarryState;
  piCarry?: PiCarryState;
  agyCarry?: AgyCarryState;
}
