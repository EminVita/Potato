export type Message = Readonly<
  { id: string; timestamp: number } & (
    | { kind: 'user' | 'assistant'; text: string }
    | { kind: 'tool_call'; callId: string; name: string; argumentsJson: string; groupId: string }
    | { kind: 'tool_result'; callId: string; name: string; text: string; isError: boolean }
  )
>

export interface ReadonlySessionSnapshot {
  readonly sessionId: string
  readonly revision: number
  readonly messages: readonly Message[]
}

export type AgentEvent = Readonly<{ streamId: string } & (
  | { type: 'turn_start' | 'turn_end' }
  | { type: 'text_delta'; text: string }
  | { type: 'command_output'; callId: string; text: string }
  | { type: 'tool_start' | 'tool_end'; callId: string; name: string; message?: string }
  | { type: 'error'; message: string }
)>

export interface AuthStatus {
  source: 'oauth' | 'api_key' | 'none'
  hasPiOAuth: boolean
  models: { id: string; name: string }[]
  selectedModelId: string | null
}

export type SubagentStatus = 'queued' | 'running' | 'pausing' | 'paused' | 'completed' | 'failed' | 'cancelled'
export type SteeringSource = 'user' | 'coordinator'
export interface SteeringCommand {
  readonly commandId: string
  readonly runId: string
  readonly seq: number
  readonly source: SteeringSource
  readonly instruction: string
  readonly status: 'queued' | 'applied' | 'rejected'
}
export interface SubagentSnapshot {
  readonly subagentId: string
  readonly title: string
  readonly goal: string
  readonly generation: number
  readonly stateVersion: number
  readonly status: SubagentStatus
  readonly currentTool: string | null
  readonly streamingText: string
  readonly logs: readonly Readonly<{ seq: number; text: string }>[]
  readonly modifiedFiles: readonly string[]
  readonly checkpoint: 'pending' | 'ready' | 'rolling_back' | 'rolled_back' | 'failed'
  readonly commands: readonly SteeringCommand[]
}

export interface WorkspaceInfo {
  path: string
  isSandbox: boolean
}

export const channels = {
  inlineList: 'harness:inline:list',
  inlineCreate: 'harness:inline:create',
  inlineReply: 'harness:inline:reply',
  inlineCancel: 'harness:inline:cancel',
  inlineRetry: 'harness:inline:retry',
  inlineResolve: 'harness:inline:resolve',
  inlineRebind: 'harness:inline:rebind',
  inlineDelete: 'harness:inline:delete',
  inlineStream: 'harness:inline:stream',
  workspaceFiles: 'harness:workspace:files',
  sessionCompact: 'harness:session:compact',
  workspaceGet: 'harness:workspace:get',
  workspaceSelect: 'harness:workspace:select',
  workspaceReset: 'harness:workspace:reset-sandbox',
  authStatus: 'harness:auth:status', authLogin: 'harness:auth:login',
  authSelectModel: 'harness:auth:select-model',
  list: 'harness:sessions:list', create: 'harness:sessions:create',
  send: 'harness:chat:send', stream: 'harness:chat:stream',
  approvalsList: 'harness:approvals:list',
  approvalsChanged: 'harness:approvals:changed',
  approvalRespond: 'harness:approvals:respond',
  subagentList: 'harness:subagents:list', subagentInspect: 'harness:subagents:inspect',
  subagentSteer: 'harness:subagents:steer', subagentPause: 'harness:subagents:pause',
  subagentResume: 'harness:subagents:resume', subagentKill: 'harness:subagents:kill',
  subagentRollback: 'harness:subagents:rollback', subagentState: 'harness:subagents:state',
} as const

export interface CompactionSummary {
  modelId: string
  maxInputTokens: number
  originalTokens: number
  retainedTokens: number
  originalMessages: number
  retainedMessages: number
}

export type SendMode = 'direct' | 'subagent'
export interface CommandApproval {
  id: string
  workspace: string
  script: 'test' | 'build'
  command: string
}

export interface HarnessApi {
  listCommandApprovals(): Promise<CommandApproval[]>
  onCommandApprovals(listener: (requests: CommandApproval[]) => void): () => void
  respondToCommandApproval(id: string, allowed: boolean): Promise<void>
  inlineList(sessionId: string): Promise<InlineAnnotationThread[]>
  inlineCreate(target: InlineTarget, comment: string): Promise<InlineAnnotationThread>
  inlineReply(id: string, comment: string): Promise<InlineAnnotationThread>
  inlineCancel(id: string): Promise<void>
  inlineRetry(id: string): Promise<InlineAnnotationThread>
  inlineResolve(id: string, status: 'resolved' | 'detached'): Promise<InlineAnnotationThread>
  inlineRebind(id: string, target: InlineTarget): Promise<InlineAnnotationThread>
  inlineDelete(id: string): Promise<void>
  onInlineStream(listener: (events: InlineEvent[]) => void): () => void
  workspaceFiles(query?: string): Promise<string[]>
  compactSession(sessionId: string): Promise<CompactionSummary>
  getWorkspace(): Promise<WorkspaceInfo>
  selectWorkspace(): Promise<WorkspaceInfo>
  resetWorkspace(): Promise<WorkspaceInfo>
  authStatus(): Promise<AuthStatus>
  authLogin(): Promise<AuthStatus>
  authSelectModel(modelId: string): Promise<AuthStatus>
  list(): Promise<ReadonlySessionSnapshot[]>
  create(): Promise<ReadonlySessionSnapshot>
  send(sessionId: string, text: string, mode: SendMode): Promise<ReadonlySessionSnapshot>
  listSubagents(): Promise<SubagentSnapshot[]>
  inspectSubagent(id: string): Promise<SubagentSnapshot>
  steerSubagent(id: string, instruction: string): Promise<SteeringCommand>
  pauseSubagent(id: string): Promise<SubagentSnapshot>
  resumeSubagent(id: string): Promise<SubagentSnapshot>
  killSubagent(id: string): Promise<SubagentSnapshot>
  rollbackSubagent(id: string): Promise<SubagentSnapshot>
  onSubagentState(listener: (snapshot: SubagentSnapshot) => void): () => void
  onStream(listener: (events: AgentEvent[]) => void): () => void
}

export interface InlineAnchor {
  revision: number
  textProjectionVersion: string
  startOffset: number
  endOffset: number
  exact: string
  prefix: string
  suffix: string
  blockHint?: string
}

export interface InlineAnnotationThread {
  id: string
  sessionId: string
  targetMessageId: string
  anchor: InlineAnchor
  originalQuote: string
  context: string
  status: 'open' | 'resolved' | 'detached'
  version: number
  messages: InlineMessage[]
}

export interface InlineMessage {
  replyId: string
  role: 'user' | 'assistant'
  content: string
  status: 'streaming' | 'completed' | 'failed' | 'cancelled'
  error?: string
  createdAt: number
}

export type InlineTarget = Pick<InlineAnnotationThread, 'sessionId' | 'targetMessageId' | 'anchor'>
export type InlineEvent = { streamId: string; threadId: string; replyId: string; seq: number } & (
  | { type: 'text_delta'; text: string; offset: number }
  | { type: 'state'; thread: InlineAnnotationThread }
  | { type: 'deleted'; sessionId: string }
)
