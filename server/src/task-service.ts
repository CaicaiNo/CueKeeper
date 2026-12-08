import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import type {
  AdminTaskPatchRequest, AgentEvent, ClientRecord, FlowStepSpec, PublicationCase, TaskCounts, TaskRecord,
  TaskStep, TaskStepState,
} from '../../shared/src/protocol.js';
import { idPattern, limits, sha256Pattern } from '../../shared/src/protocol.js';
import type { ServerSettings } from './server-config.js';
import type { ServerStore, StoredClientRecord } from './server-store.js';
import type { EventLog } from './event-log.js';
import type { Hub } from './hub.js';
import { errors, isRecord } from './http.js';

const timestamp = () => new Date().toISOString();
const parameterKey = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const envKey = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const terminalStates = new Set(['passed', 'failed', 'blocked', 'cancelled', 'interrupted', 'skipped']);

function text(value: unknown, field: string, max: number, required = true): string | undefined {
  if (value === undefined && !required) return undefined;
  if (typeof value !== 'string' || (required && !value) || value.length > max) {
    throw errors.badRequest(`${field} must be a string of at most ${max} characters`);
  }
  return value;
}

function optionalBoolean(value: unknown, field: string) {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw errors.badRequest(`${field} must be a boolean`);
  return value;
}

function integer(value: unknown, field: string, minimum: number, maximum: number, fallback: number) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    throw errors.badRequest(`${field} must be an integer from ${minimum} to ${maximum}`);
  }
  return value as number;
}

function rejectKeys(value: Record<string, unknown>, allowed: readonly string[], field: string) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw errors.badRequest(`Unknown ${field} field: ${key}`);
  }
}

function validateInputs(value: unknown, field: string): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || Object.keys(value).length > 100) {
    throw errors.badRequest(`${field} must be an object with at most 100 entries`);
  }
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (!parameterKey.test(key)) throw errors.badRequest(`${field} has an invalid parameter name`);
    if (typeof item !== 'string' || item.length > 4000) {
      throw errors.badRequest(`${field}.${key} must be a string of at most 4000 characters`);
    }
    result[key] = item;
  }
  return result;
}

function validateEnv(value: unknown, field: string): Record<string, string | { secretEnv: string }> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || Object.keys(value).length > 32) {
    throw errors.badRequest(`${field} must be an object with at most 32 entries`);
  }
  const result: Record<string, string | { secretEnv: string }> = {};
  for (const [key, item] of Object.entries(value)) {
    if (!envKey.test(key)) throw errors.badRequest(`${field} has an invalid environment key`);
    if (typeof item === 'string') {
      if (item.length > 8192 || item.includes('\0')) throw errors.badRequest(`${field}.${key} is invalid`);
      result[key] = item;
      continue;
    }
    if (!isRecord(item) || Object.keys(item).length !== 1 || typeof item.secretEnv !== 'string' ||
        !envKey.test(item.secretEnv)) {
      throw errors.badRequest(`${field}.${key} must be a string or {"secretEnv":"NAME"}`);
    }
    result[key] = { secretEnv: item.secretEnv };
  }
  return result;
}

function validateStep(value: unknown, index: number): TaskStep {
  if (!isRecord(value)) throw errors.badRequest(`steps[${index}] must be an object`);
  const id = text(value.id, `steps[${index}].id`, limits.maxIdLength) as string;
  if (!idPattern.test(id)) throw errors.badRequest(`steps[${index}].id is invalid`);
  const kind = value.kind;
  if (kind === 'flow') {
    rejectKeys(value, ['id', 'kind', 'name', 'flowId', 'flowSha256', 'inputs', 'dryRun', 'headed', 'report'],
      `steps[${index}]`);
    const flowId = text(value.flowId, `steps[${index}].flowId`, limits.maxIdLength) as string;
    if (!idPattern.test(flowId)) throw errors.badRequest(`steps[${index}].flowId is invalid`);
    const flowSha256 = text(value.flowSha256, `steps[${index}].flowSha256`, 64) as string;
    if (!sha256Pattern.test(flowSha256)) throw errors.badRequest(`steps[${index}].flowSha256 is invalid`);
    const step: FlowStepSpec = { id, kind, flowId, flowSha256 };
    const name = text(value.name, `steps[${index}].name`, limits.maxNameLength, false);
    if (name !== undefined) step.name = name;
    const inputs = validateInputs(value.inputs, `steps[${index}].inputs`);
    if (inputs !== undefined) step.inputs = inputs;
    const dryRun = optionalBoolean(value.dryRun, `steps[${index}].dryRun`);
    if (dryRun !== undefined) step.dryRun = dryRun;
    const headed = optionalBoolean(value.headed, `steps[${index}].headed`);
    if (headed !== undefined) step.headed = headed;
    const report = optionalBoolean(value.report, `steps[${index}].report`);
    if (report !== undefined) step.report = report;
    return step;
  }
  if (kind === 'shell') {
    rejectKeys(value, ['id', 'kind', 'name', 'argv', 'command', 'cwd', 'env', 'timeoutMs', 'expectedExitCode',
      'captureOutput'], `steps[${index}]`);
    const hasArgv = value.argv !== undefined;
    const hasCommand = value.command !== undefined;
    if (hasArgv === hasCommand) throw errors.badRequest(`steps[${index}] needs exactly one of argv or command`);
    const step: Extract<TaskStep, { kind: 'shell' }> = { id, kind };
    const name = text(value.name, `steps[${index}].name`, limits.maxNameLength, false);
    if (name !== undefined) step.name = name;
    if (hasArgv) {
      if (!Array.isArray(value.argv) || value.argv.length < 1 || value.argv.length > 65 ||
          value.argv.some(item => typeof item !== 'string' || item.length > 8192 || item.includes('\0'))) {
        throw errors.badRequest(`steps[${index}].argv must be 1 to 65 strings`);
      }
      step.argv = value.argv as string[];
    } else {
      const command = text(value.command, `steps[${index}].command`, 65_536) as string;
      if (command.includes('\0')) throw errors.badRequest(`steps[${index}].command contains NUL`);
      step.command = command;
    }
    const cwd = text(value.cwd, `steps[${index}].cwd`, 1024, false);
    if (cwd !== undefined) step.cwd = cwd;
    const env = validateEnv(value.env, `steps[${index}].env`);
    if (env !== undefined) step.env = env;
    step.timeoutMs = integer(value.timeoutMs, `steps[${index}].timeoutMs`, 1, 120_000, 30_000);
    step.expectedExitCode = integer(value.expectedExitCode, `steps[${index}].expectedExitCode`, 0, 255, 0);
    const capture = optionalBoolean(value.captureOutput, `steps[${index}].captureOutput`);
    if (capture !== undefined) step.captureOutput = capture;
    return step;
  }
  if (kind === 'wait') {
    rejectKeys(value, ['id', 'kind', 'name', 'durationMs'], `steps[${index}]`);
    const step: Extract<TaskStep, { kind: 'wait' }> = {
      id, kind, durationMs: integer(value.durationMs, `steps[${index}].durationMs`, 1, 300_000, 1_000),
    };
    const name = text(value.name, `steps[${index}].name`, limits.maxNameLength, false);
    if (name !== undefined) step.name = name;
    return step;
  }
  if (kind === 'note') {
    rejectKeys(value, ['id', 'kind', 'name', 'text'], `steps[${index}]`);
    const step: Extract<TaskStep, { kind: 'note' }> = {
      id, kind, text: text(value.text, `steps[${index}].text`, 4000) as string,
    };
    const name = text(value.name, `steps[${index}].name`, limits.maxNameLength, false);
    if (name !== undefined) step.name = name;
    return step;
  }
  throw errors.badRequest(`steps[${index}].kind must be flow, shell, wait or note`);
}

export function validateSteps(value: unknown): TaskStep[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > limits.maxTaskSteps) {
    throw errors.badRequest(`steps must be an array of 1 to ${limits.maxTaskSteps} steps`);
  }
  const steps = value.map((step, index) => validateStep(step, index));
  if (new Set(steps.map(step => step.id)).size !== steps.length) {
    throw errors.badRequest('Task step ids must be unique');
  }
  if (Buffer.byteLength(JSON.stringify(steps)) > limits.maxTaskBytes) {
    throw errors.badRequest('Task steps exceed the size limit');
  }
  return steps;
}

function freshState(step: TaskStep): TaskStepState {
  return { stepId: step.id, kind: step.kind, state: 'pending' };
}

export function countsOf(task: Pick<TaskRecord, 'steps' | 'stepStates'>): TaskCounts {
  const states = task.stepStates.map(step => step.state);
  const total = task.steps.length;
  const passed = states.filter(state => state === 'passed').length;
  const failed = states.filter(state => state === 'failed').length;
  const blocked = states.filter(state => state === 'blocked').length;
  const skipped = states.filter(state => state === 'skipped').length;
  const settled = new Set(['passed', 'failed', 'blocked', 'skipped', 'cancelled', 'interrupted']);
  const notCompleted = states.filter(state => !settled.has(state)).length;
  return { total, passed, failed, blocked, skipped, notCompleted };
}

function clientView(store: ServerStore, client: StoredClientRecord, connected: boolean): ClientRecord {
  const { tokenSha256: _token, ...visible } = client;
  const active = store.activeTaskFor(client.id);
  const queued = store.queuedTasksFor(client.id).length;
  const status: ClientRecord['status'] = client.status === 'disabled'
    ? 'disabled'
    : !connected ? 'offline'
      : active && (active.state === 'running' || active.state === 'assigned' || active.state === 'paused')
        ? 'busy' : 'online';
  return {
    ...visible,
    status,
    connected,
    ...(active ? { activeTaskId: active.id } : {}),
    queuedTaskCount: queued,
  };
}

export class TaskService {
  private serverSeq = 0;

  constructor(
    private readonly store: ServerStore,
    private readonly hub: Hub,
    private readonly eventLog: EventLog,
    private readonly settings: ServerSettings,
  ) {}

  clientView(client: StoredClientRecord) {
    return clientView(this.store, client, this.hub.isAgentConnected(client.id));
  }

  allClientViews() {
    return this.store.state.clients.map(client => this.clientView(client));
  }

  private nextServerSeq() {
    return ++this.serverSeq;
  }

  private async log(
    task: TaskRecord, source: 'server' | 'agent', type: string, data: unknown, agentSeq?: number,
  ) {
    task.eventSeq = (task.eventSeq ?? 0) + 1;
    const record = {
      seq: task.eventSeq,
      at: timestamp(),
      source,
      type,
      ...(agentSeq === undefined ? {} : { agentSeq }),
      data,
    };
    await this.eventLog.append(task.id, record);
    return record;
  }

  private broadcast(type: Parameters<Hub['broadcastAdmin']>[0]['type'], payload: Record<string, unknown>) {
    this.hub.broadcastAdmin({ type, at: timestamp(), ...payload } as Parameters<Hub['broadcastAdmin']>[0]);
  }

  private async assign(task: TaskRecord) {
    const now = timestamp();
    task.state = 'assigned';
    task.assignedAt = now;
    task.updatedAt = now;
    const record = await this.log(task, 'server', 'task.assigned', { taskId: task.id, revision: task.revision });
    this.broadcast('task.updated', { task, taskId: task.id, clientId: task.clientId });
    this.hub.sendAgent(task.clientId, {
      seq: this.nextServerSeq(),
      type: 'task.assigned',
      at: now,
      task,
    });
    return record;
  }

  /** Move the next queued task to an idle connected client. */
  async dispatchNext(clientId: string) {
    if (this.store.activeTaskFor(clientId)) return;
    if (!this.hub.isAgentConnected(clientId)) return;
    const client = this.store.clientFor(clientId);
    if (!client || client.status === 'disabled') return;
    // Stable sort preserves publication order for cases enqueued together.
    const next = this.store.queuedTasksFor(clientId)
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt))[0];
    if (!next) return;
    await this.assign(next);
    await this.store.persist();
  }

  async create(clientIds: string[], steps: TaskStep[], name?: string, queueOnly = false, failurePolicy?: PublicationCase['failurePolicy']) {
    if (!Array.isArray(clientIds) || clientIds.length < 1 || clientIds.length > 100) {
      throw errors.badRequest('clientIds must contain 1 to 100 client ids');
    }
    if (new Set(clientIds).size !== clientIds.length) throw errors.badRequest('clientIds must be unique');
    const clients = clientIds.map(clientId => {
      if (!idPattern.test(clientId)) throw errors.badRequest(`Invalid client id: ${clientId}`);
      const client = this.store.clientFor(clientId);
      if (!client) throw errors.notFound(`Unknown client: ${clientId}`);
      if (client.status === 'disabled') throw errors.conflict('CLIENT_DISABLED', `Client ${clientId} is disabled`);
      return client;
    });
    for (const step of steps) {
      if (step.kind === 'flow') {
        const flow = this.store.flowFor(step.flowSha256);
        if (!flow) {
          throw errors.badRequest(`Flow ${step.flowSha256} is not available on the server; sync the client first`);
        }
        if (flow.id !== step.flowId) {
          throw errors.badRequest(`Flow ${step.flowSha256} is ${flow.id}, not ${step.flowId}`);
        }
        if (flow.gapCount) {
          const where = flow.gapSteps?.length ? ` at ${flow.gapSteps.join(', ')}` : '';
          throw errors.conflict('FLOW_HAS_GAPS',
            `Flow ${flow.id} has ${flow.gapCount} unresolved capture gap${flow.gapCount === 1 ? '' : 's'}${where}; ` +
            'resolve them in the client workbench before dispatching');
        }
      }
    }
    const taskName = name === undefined ? `Task ${new Date().toISOString()}` : text(name, 'name', limits.maxNameLength) as string;
    // Agents already execute a single pinned flow and upload artifacts under its
    // task id. Keep that boundary: never share an artifact slot between cases.
    const publicationId = failurePolicy ? `pub_${randomUUID()}` : undefined;
    const groups = publicationId ? steps.map(step => [step]) : [steps];
    if (publicationId && groups.length * clients.length > limits.maxTaskSteps) {
      throw errors.badRequest(`A publication is limited to ${limits.maxTaskSteps} client/case runs`);
    }
    const createdAt = timestamp();
    const tasks: TaskRecord[] = clients.flatMap(client => groups.map((caseSteps, index) => {
      const flow = caseSteps.length === 1 && caseSteps[0].kind === 'flow' ? caseSteps[0] : undefined;
      const record = flow && this.store.flowFor(flow.flowSha256);
      const stepStates = caseSteps.map(freshState);
      return {
        id: `tsk_${randomUUID()}`, clientId: client.id, name: taskName, state: 'queued' as const,
        ...(publicationId && failurePolicy ? { publication: { id: publicationId, index, total: groups.length, failurePolicy } } : {}),
        revision: 1, steps: structuredClone(caseSteps), stepStates,
        ...(record ? { flowId: record.id, flowSha256: record.sha256, flowHash: record.flowHash, flowName: record.name } : {}),
        counts: countsOf({ steps: caseSteps, stepStates }), createdAt, updatedAt: createdAt,
      };
    }));
    for (const task of tasks) await this.log(task, 'server', 'task.created', { taskId: task.id, revision: 1 });
    for (const task of tasks) this.store.addTask(task);
    await this.store.persist();
    for (const task of tasks) this.broadcast('task.created', { task, taskId: task.id, clientId: task.clientId });
    if (!queueOnly) for (const client of clients) await this.dispatchNext(client.id);
    return tasks;
  }

  async patch(taskId: string, body: AdminTaskPatchRequest) {
    const task = this.store.taskFor(taskId);
    if (!task) throw errors.notFound('Unknown task');
    if (task.publication) throw errors.conflict('PUBLISHED_CASE', 'Published cases are immutable');
    if (terminalStates.has(task.state)) throw errors.conflict('TASK_FINISHED', 'A finished task cannot be edited');
    if (!Number.isInteger(body.revision) || body.revision !== task.revision) {
      throw errors.conflict('TASK_REVISION_CONFLICT', `The task is at revision ${task.revision}`);
    }
    if (body.name !== undefined) task.name = text(body.name, 'name', limits.maxNameLength) as string;
    const current = task.currentStepIndex;
    if (body.steps !== undefined) {
      const steps = validateSteps(body.steps);
      if (current !== undefined) {
        const lockedOld = JSON.stringify(task.steps.slice(0, current + 1));
        const lockedNew = JSON.stringify(steps.slice(0, current + 1));
        if (lockedOld !== lockedNew) {
          throw errors.conflict('TASK_STEP_LOCKED', 'Steps up to the current one are already executing; pause first');
        }
      }
      const oldStates = new Map(task.stepStates.map(state => [state.stepId, state]));
      task.steps = steps;
      task.stepStates = steps.map((step, index) => {
        if (current !== undefined && index <= current) return oldStates.get(step.id) ?? freshState(step);
        return freshState(step);
      });
    }
    if (body.appendSteps !== undefined) {
      const appended = validateSteps(body.appendSteps);
      const ids = new Set(task.steps.map(step => step.id));
      for (const step of appended) {
        if (ids.has(step.id)) throw errors.badRequest(`Duplicate step id: ${step.id}`);
        ids.add(step.id);
      }
      if (task.steps.length + appended.length > limits.maxTaskSteps) {
        throw errors.badRequest(`A task cannot have more than ${limits.maxTaskSteps} steps`);
      }
      task.steps.push(...appended);
      task.stepStates.push(...appended.map(freshState));
    }
    task.counts = countsOf(task);
    task.revision++;
    task.updatedAt = timestamp();
    await this.log(task, 'server', 'task.updated', { taskId: task.id, revision: task.revision });
    this.broadcast('task.updated', { task, taskId: task.id, clientId: task.clientId });
    this.hub.sendAgent(task.clientId, {
      seq: this.nextServerSeq(), type: 'task.updated', at: timestamp(), task,
    });
    await this.store.persist();
    return task;
  }

  async pause(taskId: string) {
    const task = this.store.taskFor(taskId);
    if (!task) throw errors.notFound('Unknown task');
    if (terminalStates.has(task.state)) throw errors.conflict('TASK_FINISHED', 'The task is already finished');
    if (task.state === 'paused') return task;
    if (task.publication && task.state === 'queued') throw errors.conflict('CASE_QUEUED', 'Only an active case can be paused');
    task.state = 'paused';
    task.pauseRequested = true;
    task.updatedAt = timestamp();
    await this.log(task, 'server', 'task.paused', { taskId: task.id });
    this.broadcast('task.updated', { task, taskId: task.id, clientId: task.clientId });
    this.hub.sendAgent(task.clientId, {
      seq: this.nextServerSeq(), type: 'task.paused', at: timestamp(), taskId: task.id, revision: task.revision,
    });
    await this.store.persist();
    return task;
  }

  async resume(taskId: string) {
    const task = this.store.taskFor(taskId);
    if (!task) throw errors.notFound('Unknown task');
    if (terminalStates.has(task.state)) throw errors.conflict('TASK_FINISHED', 'The task is already finished');
    if (task.state !== 'paused') throw errors.conflict('TASK_NOT_PAUSED', 'The task is not paused');
    task.state = task.startedAt ? 'running' : task.assignedAt ? 'assigned' : 'queued';
    task.pauseRequested = false;
    task.updatedAt = timestamp();
    await this.log(task, 'server', 'task.resumed', { taskId: task.id });
    this.broadcast('task.updated', { task, taskId: task.id, clientId: task.clientId });
    this.hub.sendAgent(task.clientId, {
      seq: this.nextServerSeq(), type: 'task.resumed', at: timestamp(), taskId: task.id, revision: task.revision,
    });
    await this.store.persist();
    if (task.state === 'queued') await this.dispatchNext(task.clientId);
    return task;
  }

  /** Delete one finished task and its event/report files. */
  async remove(taskId: string) {
    const task = this.store.taskFor(taskId);
    if (!task) throw errors.notFound(`Unknown task: ${taskId}`);
    if (!terminalStates.has(task.state)) {
      throw errors.conflict('TASK_RUNNING', 'Only a finished task can be deleted');
    }
    this.store.removeTask(task.id);
    await rm(this.store.eventPath(task.id), { force: true }).catch(() => undefined);
    await rm(this.store.taskResultDir(task.id), { recursive: true, force: true }).catch(() => undefined);
    await this.store.persist();
    this.broadcast('task.deleted', { taskId: task.id, clientId: task.clientId });
    return task;
  }

  /** Delete every finished task for one client, keeping active ones. */
  async removeFinished(clientId: string) {
    if (!this.store.clientFor(clientId)) throw errors.notFound(`Unknown client: ${clientId}`);
    const finished = this.store.tasksForClient(clientId)
      .filter(task => terminalStates.has(task.state));
    for (const task of finished) {
      this.store.removeTask(task.id);
      await rm(this.store.eventPath(task.id), { force: true }).catch(() => undefined);
      await rm(this.store.taskResultDir(task.id), { recursive: true, force: true }).catch(() => undefined);
    }
    if (finished.length) await this.store.persist();
    for (const task of finished) {
      this.broadcast('task.deleted', { taskId: task.id, clientId: task.clientId });
    }
    return { deleted: finished.length };
  }

  private async skipAfterFailure(task: TaskRecord) {
    const pub = task.publication;
    if (pub?.failurePolicy !== 'stop' || task.state === 'passed') return;
    const skipped = this.store.queuedTasksFor(task.clientId).filter(next =>
      next.publication?.id === pub.id && next.publication.index > pub.index);
    for (const next of skipped) {
      next.state = 'skipped';
      next.updatedAt = next.finishedAt = timestamp();
      for (const step of next.stepStates) {
        step.state = 'skipped';
        step.message = `前序用例 ${pub.index + 1} 未通过，未执行`;
      }
      next.counts = countsOf(next);
    }
    for (const next of skipped) {
      await this.log(next, 'server', 'task.skipped', { previousTaskId: task.id });
      this.broadcast('task.finished', { task: next, taskId: next.id, clientId: next.clientId });
    }
  }

  async cancel(taskId: string, reason?: string) {
    const task = this.store.taskFor(taskId);
    if (!task) throw errors.notFound('Unknown task');
    if (terminalStates.has(task.state)) return task;
    task.state = 'cancelled';
    task.cancelledAt = timestamp();
    task.finishedAt = task.cancelledAt;
    task.updatedAt = task.cancelledAt;
    task.counts = countsOf(task);
    task.error = { code: 'TASK_CANCELLED', message: reason ?? 'Cancelled by the operator' };
    await this.skipAfterFailure(task);
    await this.log(task, 'server', 'task.cancelled', { taskId: task.id, reason });
    this.broadcast('task.finished', { task, taskId: task.id, clientId: task.clientId });
    this.hub.sendAgent(task.clientId, {
      seq: this.nextServerSeq(), type: 'task.cancelled', at: timestamp(), taskId: task.id, revision: task.revision,
      reason,
    });
    await this.store.persist();
    await this.dispatchNext(task.clientId);
    return task;
  }

  /** Attach the report the agent uploaded after a run and notify the console. */
  async attachResult(task: TaskRecord, result: NonNullable<TaskRecord['result']>) {
    task.result = result;
    task.updatedAt = timestamp();
    await this.log(task, 'agent', 'task.result', { taskId: task.id, result });
    this.broadcast('task.updated', { task, taskId: task.id, clientId: task.clientId });
    await this.store.persist();
    return task;
  }

  /** Validate and apply a batch of agent events, returning accepted sequences. */
  async applyEvents(client: StoredClientRecord, events: AgentEvent[]) {
    if (events.length > limits.maxEventBatch) throw errors.tooLarge('Too many events in one batch');
    const sorted = [...events].sort((left, right) => left.seq - right.seq);
    // Validate every target before writing anything. A bad event in the middle
    // of a batch must not leave a partial log behind.
    for (const event of sorted) {
      const task = this.store.taskFor(event.taskId);
      if (!task) throw errors.badRequest(`Unknown task in event: ${event.taskId}`);
      if (task.clientId !== client.id) throw errors.forbidden('The task belongs to another client');
      if (!Number.isInteger(event.seq) || event.seq < 1) throw errors.badRequest('Event seq must be a positive integer');
    }
    let accepted = 0;
    let lastSeq = 0;
    const finished: TaskRecord[] = [];
    for (const event of sorted) {
      const task = this.store.taskFor(event.taskId)!;
      if (task.lastAgentSeq !== undefined && event.seq <= task.lastAgentSeq) continue;
      if (terminalStates.has(task.state) && event.type !== 'task.finished') continue;
      await this.applyEvent(task, event);
      task.lastAgentSeq = event.seq;
      lastSeq = Math.max(lastSeq, event.seq);
      accepted++;
      if (event.type === 'task.finished') finished.push(task);
    }
    client.lastSeenAt = timestamp();
    await this.store.persist();
    for (const task of finished) await this.dispatchNext(task.clientId);
    return { accepted, lastSeq };
  }

  private async applyEvent(task: TaskRecord, event: AgentEvent) {
    const now = event.at && !Number.isNaN(Date.parse(event.at)) ? event.at : timestamp();
    if (event.type === 'task.started') {
      if (task.state === 'queued') task.state = 'assigned';
      task.state = 'running';
      task.startedAt = now;
      task.currentStepIndex = 0;
      task.updatedAt = now;
    } else if (event.type === 'task.progress') {
      if (task.state !== 'paused') task.state = 'running';
      if (event.currentStepIndex !== undefined) task.currentStepIndex = event.currentStepIndex;
      task.updatedAt = now;
    } else if (event.type === 'step.started') {
      if (task.state !== 'paused') task.state = 'running';
      task.startedAt ??= now;
      task.currentStepIndex = event.index;
      task.updatedAt = now;
      const state = task.stepStates[event.index];
      if (state && state.stepId === event.stepId) {
        state.state = 'running';
        state.startedAt = event.startedAt ?? now;
      }
    } else if (event.type === 'step.output') {
      const state = task.stepStates.find(step => step.stepId === event.stepId);
      if (state) {
        const key = event.stream;
        const current = state[key] ?? '';
        state[key] = (current + event.text).slice(0, limits.maxShellOutputBytes);
        if (current.length + event.text.length > limits.maxShellOutputBytes) state.outputTruncated = true;
      }
      task.updatedAt = now;
    } else if (event.type === 'flow.step') {
      const state = task.stepStates.find(step => step.stepId === event.stepId);
      if (state) {
        state.flowSteps ??= [];
        if (state.flowSteps.length < 500) state.flowSteps.push(event.entry);
      }
      task.updatedAt = now;
    } else if (event.type === 'step.finished') {
      const state = task.stepStates[event.index];
      if (state && state.stepId === event.stepId) {
        state.state = event.state;
        state.finishedAt = now;
        state.durationMs = event.durationMs;
        if (event.code !== undefined) state.code = event.code;
        if (event.message !== undefined) state.message = event.message;
        if (event.exitCode !== undefined) state.exitCode = event.exitCode;
        if (event.stdout !== undefined) state.stdout = event.stdout.slice(0, limits.maxShellOutputBytes);
        if (event.stderr !== undefined) state.stderr = event.stderr.slice(0, limits.maxShellOutputBytes);
        if (event.outputTruncated !== undefined) state.outputTruncated = event.outputTruncated;
        if (event.flowSteps !== undefined) state.flowSteps = event.flowSteps.slice(0, 500);
      }
      task.counts = countsOf(task);
      task.updatedAt = now;
    } else if (event.type === 'task.finished') {
      task.state = event.state;
      await this.skipAfterFailure(task);
      task.finishedAt = now;
      task.currentStepIndex = undefined;
      if (event.counts) task.counts = { ...task.counts, ...event.counts };
      else task.counts = countsOf(task);
      if (event.code || event.message) {
        task.error = { code: event.code ?? 'TASK_FAILED', message: event.message ?? 'The task failed' };
      }
      task.updatedAt = now;
    }
    const record = await this.log(task, 'agent', event.type, event, event.seq);
    this.broadcast(event.type === 'task.finished' ? 'task.finished' : 'task.event', {
      task, taskId: task.id, clientId: task.clientId, event, seq: record.seq,
    });
  }

  async eventHistory(taskId: string, afterSeq?: number, limit?: number) {
    const task = this.store.taskFor(taskId);
    if (!task) throw errors.notFound('Unknown task');
    return this.eventLog.events(taskId, { afterSeq, limit });
  }

  markSeen(client: StoredClientRecord) {
    client.lastSeenAt = timestamp();
  }

  settingsView() {
    return {
      heartbeatIntervalMs: this.settings.heartbeatIntervalMs,
      allowShell: this.settings.allowShell,
      requireLocalShellApproval: this.settings.requireLocalShellApproval,
      updateCheckIntervalMs: this.settings.updateCheckIntervalMs,
    };
  }
}
