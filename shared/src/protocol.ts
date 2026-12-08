/**
 * Wire contract shared by the CueKeeper server, the desktop/CLI agent and the
 * admin console. This module is dependency-free on purpose: it must compile on
 * a headless server as well as inside the macOS client bundle.
 *
 * The protocol is HTTP/1.1. The server pushes work and live state with
 * Server-Sent Events; the agent and the admin console POST their own events.
 * Every request is authenticated with a bearer token. SSE is one-way, so a
 * reconnect starts with a state snapshot instead of an event replay.
 */

export const protocolVersion = 1;

/** Protocol hard limits; the server rejects documents above them. */
export const limits = {
  maxClients: 10_000,
  maxTasks: 200_000,
  maxTaskSteps: 200,
  maxTaskBytes: 1_048_576,
  maxEventBatch: 500,
  maxEventBytes: 1_048_576,
  maxEventsPerTask: 20_000,
  maxFlowBytes: 4_194_304,
  maxFlowsPerClient: 5_000,
  maxShellOutputBytes: 16_384,
  maxReportJsonBytes: 16_777_216,
  maxReportBundleBytes: 268_435_456,
  maxReleaseBytes: 1_073_741_824,
  maxProxyBodyBytes: 8_388_608,
  maxTaskLogBytes: 1_048_576,
  maxNameLength: 256,
  maxIdLength: 64,
} as const;

export const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
export const sha256Pattern = /^[0-9a-f]{64}$/;
export const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export type Platform = 'macos' | 'windows' | 'linux';
export type Arch = 'arm64' | 'x64' | 'universal';
export type ReleaseChannel = 'stable' | 'beta' | 'canary';

export type TokenScope =
  | 'runs:read'
  | 'runs:write'
  | 'agent'
  | 'admin';

export type ClientStatus = 'online' | 'offline' | 'busy' | 'disabled';

export type TaskState =
  | 'skipped'
  | 'queued'
  | 'assigned'
  | 'running'
  | 'paused'
  | 'passed'
  | 'failed'
  | 'blocked'
  | 'cancelled'
  | 'interrupted';

export type StepState =
  | 'pending'
  | 'running'
  | 'passed'
  | 'failed'
  | 'blocked'
  | 'skipped'
  | 'cancelled'
  | 'interrupted';

export type StepResultState =
  | 'passed'
  | 'failed'
  | 'blocked'
  | 'skipped'
  | 'cancelled'
  | 'interrupted';

export interface ShellStepSpec {
  id: string;
  kind: 'shell';
  name?: string;
  /** Exactly one of argv/command is present. */
  argv?: string[];
  command?: string;
  /** Defaults to the agent task work directory. */
  cwd?: string;
  env?: Record<string, string | { secretEnv: string }>;
  timeoutMs?: number;
  expectedExitCode?: number;
  /** Stream stdout/stderr back to the server. */
  captureOutput?: boolean;
}

export interface FlowStepSpec {
  id: string;
  kind: 'flow';
  name?: string;
  flowId: string;
  flowSha256: string;
  inputs?: Record<string, string>;
  dryRun?: boolean;
  /** Physical input needs the desktop to be headed. */
  headed?: boolean;
  /** Pass the optional machine progress channel through. */
  report?: boolean;
}

export interface WaitStepSpec {
  id: string;
  kind: 'wait';
  name?: string;
  durationMs: number;
}

export interface NoteStepSpec {
  id: string;
  kind: 'note';
  name?: string;
  text: string;
}

export type TaskStep = ShellStepSpec | FlowStepSpec | WaitStepSpec | NoteStepSpec;

export interface TaskStepState {
  stepId: string;
  kind: TaskStep['kind'];
  state: StepState;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  code?: string;
  message?: string;
  exitCode?: number;
  /** Completed inner flow steps, newest last. */
  flowSteps?: FlowStepProgress[];
  stdout?: string;
  stderr?: string;
  outputTruncated?: boolean;
}

export interface FlowStepProgress {
  id: string;
  kind: string;
  status: StepResultState;
  atMs?: number;
  durationMs?: number;
  code?: string;
  message?: string;
}

export interface TaskCounts {
  total: number;
  passed: number;
  failed: number;
  blocked: number;
  skipped: number;
  notCompleted: number;
}

/** One scheduled client/case run belonging to a published test task. */
export interface PublicationCase {
  id: string;
  index: number;
  total: number;
  failurePolicy: 'continue' | 'stop';
}

export interface TaskRecord {
  publication?: PublicationCase;
  id: string;
  clientId: string;
  name: string;
  state: TaskState;
  revision: number;
  steps: TaskStep[];
  stepStates: TaskStepState[];
  /** Convenience display fields for a single-workflow task. */
  flowId?: string;
  flowSha256?: string;
  /** Canonical flow hash used by report.flowSha256. */
  flowHash?: string;
  flowName?: string;
  currentStepIndex?: number;
  counts: TaskCounts;
  createdAt: string;
  updatedAt: string;
  assignedAt?: string;
  startedAt?: string;
  finishedAt?: string;
  cancelledAt?: string;
  pauseRequested?: boolean;
  /** Last agent event sequence accepted by the server. */
  lastAgentSeq?: number;
  /** Last server-assigned event sequence in the task log. */
  eventSeq?: number;
  /** Final report uploaded by the agent after the run. */
  result?: TaskResult;
  error?: { code: string; message: string };
}

export interface TaskResult {
  format: 'json' | 'zip';
  sha256: string;
  bytes: number;
  flowId: string;
  status: 'passed' | 'failed' | 'blocked';
  mode: 'replay' | 'dry-run';
  uploadedAt: string;
  /** True when the bundle contains a pre-rendered viewer. */
  viewer: boolean;
}

export interface ClientFlowSummary {
  id: string;
  name: string;
  sha256: string;
  bytes: number;
  updatedAt: string;
}

export interface ClientRecord {
  id: string;
  name: string;
  /** Server-side display name; the enrollment name stays in `name`. */
  alias?: string;
  hostname?: string;
  os?: string;
  arch?: string;
  version?: string;
  status: ClientStatus;
  capabilities?: string[];
  labels?: string[];
  enrolledAt: string;
  lastSeenAt?: string;
  connectedAt?: string;
  disconnectedAt?: string;
  /** The agent has an open SSE connection. */
  connected: boolean;
  /** Local workflow inventory last reported by the agent. */
  flows: ClientFlowSummary[];
  activeTaskId?: string;
  queuedTaskCount: number;
}

export interface FlowRecord {
  id: string;
  name: string;
  sha256: string;
  /** Canonical flow hash (report.flowSha256), independent of the file bytes. */
  flowHash?: string;
  bytes: number;
  version?: number;
  /** Number of top-level steps in the workflow, when known. */
  stepCount?: number;
  /** Number of shell steps (including embedded behavior calls is not expanded). */
  shellCount?: number;
  /** Unresolved capture gaps; a flow with any gap cannot be dispatched. */
  gapCount?: number;
  /** Step ids of those gaps, for admin diagnostics. */
  gapSteps?: string[];
  sourceClientId?: string;
  createdAt: string;
  updatedAt: string;
  /** Admin-visible tags; stored alongside the immutable document. */
  tags?: string[];
}

export interface ReleaseRecord {
  id: string;
  version: string;
  platform: Platform;
  arch: Arch;
  channel: ReleaseChannel;
  filename: string;
  bytes: number;
  sha256: string;
  notes?: string;
  mandatory?: boolean;
  state: 'draft' | 'ready';
  createdAt: string;
  publishedAt?: string;
}

export interface UpdateManifest {
  available: boolean;
  currentVersion?: string;
  latest?: {
    id: string;
    version: string;
    platform: Platform;
    arch: Arch;
    channel: ReleaseChannel;
    filename: string;
    bytes: number;
    sha256: string;
    notes?: string;
    mandatory: boolean;
    /** Relative to the server base URL. */
    url: string;
    publishedAt?: string;
  };
}

export interface AgentSettings {
  heartbeatIntervalMs: number;
  /** The server allows shell steps in dispatched tasks. */
  allowShell: boolean;
  /** The agent must ask its local operator before accepting shell steps. */
  requireLocalShellApproval: boolean;
  /** The agent should check for updates on this interval. */
  updateCheckIntervalMs: number;
}

export interface AgentHello {
  protocol: number;
  serverTime: string;
  client: ClientRecord;
  tasks: TaskRecord[];
  settings: AgentSettings;
  update: UpdateManifest;
}

export interface AgentSyncRequest {
  version?: string;
  hostname?: string;
  os?: string;
  arch?: string;
  capabilities?: string[];
  flows?: ClientFlowSummary[];
}

export interface AgentSyncResponse {
  protocol: number;
  serverTime: string;
  client: ClientRecord;
  tasks: TaskRecord[];
  /** Flow digests the server does not have yet; the agent should PUT them. */
  missingFlows: string[];
  settings: AgentSettings;
  update: UpdateManifest;
}

export type AgentEventType =
  | 'task.started'
  | 'task.progress'
  | 'step.started'
  | 'step.output'
  | 'flow.step'
  | 'step.finished'
  | 'task.finished';

interface AgentEventBase {
  /** Monotonic per task; the server ignores already accepted sequences. */
  seq: number;
  type: AgentEventType;
  taskId: string;
  revision: number;
  at: string;
}

export interface TaskStartedEvent extends AgentEventBase {
  type: 'task.started';
}

export interface TaskProgressEvent extends AgentEventBase {
  type: 'task.progress';
  currentStepIndex?: number;
  message?: string;
}

export interface StepStartedEvent extends AgentEventBase {
  type: 'step.started';
  stepId: string;
  index: number;
  startedAt?: string;
}

export interface StepOutputEvent extends AgentEventBase {
  type: 'step.output';
  stepId: string;
  stream: 'stdout' | 'stderr';
  text: string;
}

export interface FlowStepEvent extends AgentEventBase {
  type: 'flow.step';
  stepId: string;
  entry: FlowStepProgress;
}

export interface StepFinishedEvent extends AgentEventBase {
  type: 'step.finished';
  stepId: string;
  index: number;
  state: StepResultState;
  durationMs?: number;
  code?: string;
  message?: string;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  outputTruncated?: boolean;
  flowSteps?: FlowStepProgress[];
}

export interface TaskFinishedEvent extends AgentEventBase {
  type: 'task.finished';
  state: Exclude<TaskState, 'queued' | 'assigned' | 'running' | 'paused'>;
  durationMs?: number;
  counts?: Partial<TaskCounts>;
  code?: string;
  message?: string;
}

export type AgentEvent =
  | TaskStartedEvent
  | TaskProgressEvent
  | StepStartedEvent
  | StepOutputEvent
  | FlowStepEvent
  | StepFinishedEvent
  | TaskFinishedEvent;

export type ServerEventType =
  | 'task.assigned'
  | 'task.updated'
  | 'task.paused'
  | 'task.resumed'
  | 'task.cancelled'
  | 'flow.sync'
  | 'flow.upload'
  | 'release.available'
  | 'server.notice'
  | 'http.request';

export interface ServerEventBase {
  seq: number;
  type: ServerEventType;
  at: string;
}

export interface TaskAssignedEvent extends ServerEventBase {
  type: 'task.assigned';
  task: TaskRecord;
}

export interface TaskUpdatedEvent extends ServerEventBase {
  type: 'task.updated';
  task: TaskRecord;
}

export interface TaskStateEvent extends ServerEventBase {
  type: 'task.paused' | 'task.resumed' | 'task.cancelled';
  taskId: string;
  revision: number;
  reason?: string;
}

export interface FlowSyncEvent extends ServerEventBase {
  type: 'flow.sync';
}

/** Upload the listed local workflows to the server on demand. */
export interface FlowUploadEvent extends ServerEventBase {
  type: 'flow.upload';
  sha256s: string[];
}

export interface ReleaseAvailableEvent extends ServerEventBase {
  type: 'release.available';
  release: UpdateManifest['latest'];
}

export interface ServerNoticeEvent extends ServerEventBase {
  type: 'server.notice';
  level: 'info' | 'warning';
  message: string;
}

/** One HTTP request the server forwards to the client's local workbench. */
export interface AgentHttpRequest {
  requestId: string;
  method: string;
  /** Absolute path on the workbench, including the query string. */
  path: string;
  headers: Record<string, string>;
  bodyBase64?: string;
}

/** The client's answer to an `http.request`, relayed back to the admin browser. */
export interface AgentHttpResponse {
  requestId: string;
  status: number;
  headers: Record<string, string>;
  bodyBase64: string;
}

export interface HttpRequestEvent extends ServerEventBase {
  type: 'http.request';
  request: AgentHttpRequest;
}

export type ServerEvent =
  | TaskAssignedEvent
  | TaskUpdatedEvent
  | TaskStateEvent
  | FlowSyncEvent
  | FlowUploadEvent
  | ReleaseAvailableEvent
  | ServerNoticeEvent
  | HttpRequestEvent;

/** Admin SSE messages; task events carry the raw agent event for live tables. */
export type AdminEventType =
  | 'client.updated'
  | 'client.online'
  | 'client.offline'
  | 'client.flows'
  | 'task.created'
  | 'task.updated'
  | 'task.event'
  | 'task.finished'
  | 'task.deleted'
  | 'flow.updated'
  | 'release.updated';

export interface AdminEvent {
  type: AdminEventType;
  at: string;
  clientId?: string;
  taskId?: string;
  flowSha256?: string;
  releaseId?: string;
  task?: TaskRecord;
  event?: AgentEvent;
  hasLog?: boolean;
}

export interface ApiErrorBody {
  requestId: string;
  error: {
    status: number;
    code: string;
    retryable: boolean;
    message: string;
  };
}

export interface EnrollRequest {
  name: string;
  hostname?: string;
  os?: string;
  arch?: string;
  version?: string;
  capabilities?: string[];
  labels?: string[];
}

export interface EnrollResponse {
  protocol: number;
  clientId: string;
  /** Returned exactly once. The agent stores it next to its local config. */
  token: string;
  serverTime: string;
}

export interface AdminTaskCreateRequest {
  /** Ordered, immutable revisions from the server library. */
  cases?: Array<{ flowSha256: string; inputs?: Record<string, string> }>;
  failurePolicy?: PublicationCase['failurePolicy'];
  name?: string;
  clientIds: string[];
  /**
   * Preferred form: dispatch one workflow file. The server builds a single
   * `flow` step. The workflow may contain shell steps; the client executes it.
   */
  flowSha256?: string;
  flowId?: string;
  inputs?: Record<string, string>;
  dryRun?: boolean;
  headed?: boolean;
  /** Advanced form: an explicit ordered step list. */
  steps?: TaskStep[];
  /** Schedule instead of dispatching immediately. */
  queueOnly?: boolean;
}

export interface AdminTaskPatchRequest {
  revision: number;
  name?: string;
  /**
   * Replace the whole step list. While a task is running, the prefix up to and
   * including the current step must stay byte-identical; only pending steps may
   * change. Use pause first to replace already-started steps.
   */
  steps?: TaskStep[];
  /** Append pending steps without replaying the existing list. */
  appendSteps?: TaskStep[];
}

export interface AdminReleaseCreateRequest {
  version: string;
  platform: Platform;
  arch: Arch;
  channel?: ReleaseChannel;
  filename: string;
  bytes: number;
  sha256: string;
  notes?: string;
  mandatory?: boolean;
}

/** Endpoint paths. Kept here so the agent, UI and tests cannot drift. */
export const paths = {
  enroll: '/api/v1/agent/enroll',
  agentSync: '/api/v1/agent/sync',
  agentStream: '/api/v1/agent/stream',
  agentEvents: '/api/v1/agent/events',
  agentFlow: (sha256: string) => `/api/v1/agent/flows/${sha256}`,
  agentTaskReport: (taskId: string) => `/api/v1/agent/tasks/${taskId}/report`,
  agentTaskLog: (taskId: string) => `/api/v1/agent/tasks/${taskId}/log`,
  agentProxy: '/api/v1/agent/proxy',
  agentUpdate: '/api/v1/agent/update',
  adminOverview: '/api/v1/admin/overview',
  adminClients: '/api/v1/admin/clients',
  adminClient: (id: string) => `/api/v1/admin/clients/${id}`,
  adminClientFlows: (id: string) => `/api/v1/admin/clients/${id}/flows`,
  adminClientRemote: (id: string) => `/api/v1/admin/clients/${id}/remote`,
  adminClientFlowUpload: (id: string) => `/api/v1/admin/clients/${id}/flows/upload`,
  adminFlows: '/api/v1/admin/flows',
  adminFlow: (sha256: string) => `/api/v1/admin/flows/${sha256}`,
  adminTasks: '/api/v1/admin/tasks',
  adminTask: (id: string) => `/api/v1/admin/tasks/${id}`,
  adminClientTasks: (id: string) => `/api/v1/admin/clients/${id}/tasks`,
  adminTaskEvents: (id: string) => `/api/v1/admin/tasks/${id}/events`,
  adminTaskReport: (id: string) => `/api/v1/admin/tasks/${id}/report`,
  adminTaskLog: (id: string) => `/api/v1/admin/tasks/${id}/log`,
  adminTaskViewer: (id: string) => `/api/v1/admin/tasks/${id}/viewer`,
  adminTaskAction: (id: string, action: 'cancel' | 'pause' | 'resume') =>
    `/api/v1/admin/tasks/${id}/${action}`,
  adminStream: '/api/v1/admin/stream',
  adminReleases: '/api/v1/admin/releases',
  adminRelease: (id: string) => `/api/v1/admin/releases/${id}`,
  adminReleaseArtifact: (id: string) => `/api/v1/admin/releases/${id}/artifact`,
  releaseArtifact: (id: string) => `/api/v1/releases/${id}/artifact`,
} as const;
