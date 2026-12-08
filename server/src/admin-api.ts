import { createReadStream, existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import type {
  AdminEvent, AdminTaskPatchRequest,
} from '../../shared/src/protocol.js';
import { idPattern, limits, sha256Pattern } from '../../shared/src/protocol.js';
import type { ServerConfig } from './server-config.js';
import { hashToken } from './server-config.js';
import type { ServerStore, StoredClientRecord } from './server-store.js';
import type { Hub } from './hub.js';
import type { TaskService } from './task-service.js';
import { validateSteps } from './task-service.js';
import type { FlowService } from './flow-service.js';
import type { ReleaseService } from './release-service.js';
import { attachmentDisposition, errors, isRecord, readJson, sendJson } from './http.js';
import type { ResultService } from './result-service.js';

function text(value: unknown, field: string, max: number, required = false) {
  if (value === undefined && !required) return undefined;
  if (typeof value !== 'string' || (required && !value) || value.length > max) {
    throw errors.badRequest(`${field} must be a string of at most ${max} characters`);
  }
  return value;
}

function bool(value: unknown, field: string) {
  if (value !== undefined && typeof value !== 'boolean') throw errors.badRequest(`${field} must be a boolean`);
  return value as boolean | undefined;
}

export class AdminApi {
  constructor(
    private readonly config: ServerConfig,
    private readonly store: ServerStore,
    private readonly hub: Hub,
    private readonly tasks: TaskService,
    private readonly flows: FlowService,
    private readonly releases: ReleaseService,
    private readonly results: ResultService,
  ) {}

  authenticate(request: IncomingMessage) {
    const header = request.headers.authorization;
    const match = typeof header === 'string' ? /^Bearer (\S+)$/.exec(header) : null;
    if (!match) throw errors.unauthenticated();
    const digest = hashToken(match[1]);
    const token = this.config.tokens.find(item => item.sha256 === digest);
    if (!token) throw errors.unauthenticated('The admin token is not valid');
    if (!token.scopes.includes('admin')) throw errors.forbidden('The token lacks the admin scope');
    return token;
  }

  private broadcast(type: AdminEvent['type'], payload: Partial<AdminEvent> = {}) {
    this.hub.broadcastAdmin({ type, at: new Date().toISOString(), ...payload });
  }

  private clientById(clientId: string) {
    if (!idPattern.test(clientId)) throw errors.badRequest('Invalid client id');
    const client = this.store.clientFor(clientId);
    if (!client) throw errors.notFound('Unknown client');
    return client;
  }

  private taskById(taskId: string) {
    if (!idPattern.test(taskId)) throw errors.badRequest('Invalid task id');
    const task = this.store.taskFor(taskId);
    if (!task) throw errors.notFound('Unknown task');
    return task;
  }

  private releaseById(releaseId: string) {
    if (!idPattern.test(releaseId)) throw errors.badRequest('Invalid release id');
    const release = this.store.releaseFor(releaseId);
    if (!release) throw errors.notFound('Unknown release');
    return release;
  }

  private clientDetail(client: StoredClientRecord) {
    return {
      client: this.tasks.clientView(client),
      tasks: this.store.tasksForClient(client.id)
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt)),
      flows: client.flows.map(flow => ({ ...flow, server: Boolean(this.store.flowFor(flow.sha256)) })),
    };
  }

  async overview(response: ServerResponse) {
    const clients = this.tasks.allClientViews();
    const tasks = this.store.state.tasks;
    const byState: Record<string, number> = {};
    for (const task of tasks) byState[task.state] = (byState[task.state] ?? 0) + 1;
    sendJson(response, 200, {
      clients: {
        total: clients.length,
        online: clients.filter(client => client.connected).length,
        busy: clients.filter(client => client.status === 'busy').length,
        offline: clients.filter(client => client.status === 'offline').length,
      },
      tasks: {
        total: tasks.length,
        running: tasks.filter(task => task.state === 'running' || task.state === 'assigned').length,
        queued: tasks.filter(task => task.state === 'queued').length,
        failed: tasks.filter(task => task.state === 'failed' || task.state === 'blocked').length,
        byState,
      },
      flows: this.store.state.flows.length,
      releases: this.store.state.releases.filter(release => release.state === 'ready').length,
      serverTime: new Date().toISOString(),
    });
  }

  listClients(response: ServerResponse) {
    const clients = this.tasks.allClientViews()
      .sort((left, right) => (right.lastSeenAt ?? '').localeCompare(left.lastSeenAt ?? '') ||
        left.name.localeCompare(right.name));
    sendJson(response, 200, { clients });
  }

  clientDetailResponse(response: ServerResponse, clientId: string) {
    const client = this.clientById(clientId);
    sendJson(response, 200, this.clientDetail(client));
  }

  clientFlows(response: ServerResponse, clientId: string) {
    const client = this.clientById(clientId);
    sendJson(response, 200, {
      flows: client.flows.map(flow => ({ ...flow, server: Boolean(this.store.flowFor(flow.sha256)) })),
    });
  }

  async patchClient(clientId: string, request: IncomingMessage) {
    const client = this.clientById(clientId);
    const value = await readJson(request, 128 * 1024);
    if (!isRecord(value)) throw errors.badRequest('Client patch must be an object');
    const name = text(value.name, 'name', limits.maxNameLength);
    const alias = text(value.alias, 'alias', limits.maxNameLength);
    const labels = value.labels;
    const disabled = bool(value.disabled, 'disabled');
    if (name !== undefined) client.name = name;
    if (alias !== undefined) client.alias = alias.trim() || undefined;
    if (labels !== undefined) {
      if (!Array.isArray(labels) || labels.length > 32 ||
          labels.some(item => typeof item !== 'string' || item.length > 256)) {
        throw errors.badRequest('labels must be an array of at most 32 strings');
      }
      client.labels = labels as string[];
    }
    if (disabled !== undefined) {
      client.status = disabled ? 'disabled' : 'offline';
      if (disabled) this.hub.disconnectAgent(client.id);
    }
    await this.store.persist();
    this.broadcast('client.updated', { clientId: client.id });
    return this.tasks.clientView(client);
  }

  async requestFlowUpload(clientId: string, request: IncomingMessage) {
    const client = this.clientById(clientId);
    if (!this.hub.isAgentConnected(client.id)) throw errors.conflict('CLIENT_OFFLINE', 'The client is not connected');
    const value = await readJson(request, 64 * 1024);
    if (!isRecord(value) || !Array.isArray(value.sha256s) ||
        value.sha256s.length < 1 || value.sha256s.length > 200) {
      throw errors.badRequest('sha256s must contain 1 to 200 digests');
    }
    const known = new Set(client.flows.map(flow => flow.sha256));
    const sha256s: string[] = [];
    for (const sha of value.sha256s) {
      if (typeof sha !== 'string' || !sha256Pattern.test(sha)) {
        throw errors.badRequest('sha256 must be a lowercase hex digest');
      }
      if (!known.has(sha)) {
        throw errors.badRequest(`Flow ${sha.slice(0, 12)} is not in the client's local inventory`);
      }
      if (!sha256s.includes(sha)) sha256s.push(sha);
    }
    this.hub.sendAgent(client.id, {
      seq: Date.now(), type: 'flow.upload', at: new Date().toISOString(), sha256s,
    });
    return { requested: sha256s.length };
  }

  listFlows(response: ServerResponse) {
    const flows = [...this.store.state.flows]
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.sha256.localeCompare(right.sha256));
    sendJson(response, 200, { flows });
  }

  async downloadFlow(response: ServerResponse, sha256: string, download: boolean) {
    const { flow, raw } = await this.flows.read(sha256);
    response.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(Buffer.byteLength(raw)),
      ...(download ? {
        'Content-Disposition': attachmentDisposition(`${flow.name}.flow.json`),
      } : {}),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    response.end(raw);
  }

  listTasks(response: ServerResponse, url: URL) {
    const clientId = url.searchParams.get('clientId');
    const state = url.searchParams.get('state');
    const limitText = url.searchParams.get('limit') ?? '100';
    if (!/^\d+$/.test(limitText)) throw errors.badRequest('limit must be a decimal integer');
    const limit = Math.min(Math.max(Number(limitText), 1), 500);
    let tasks = [...this.store.state.tasks];
    if (clientId !== null) {
      if (!idPattern.test(clientId)) throw errors.badRequest('clientId is invalid');
      tasks = tasks.filter(task => task.clientId === clientId);
    }
    if (state !== null) tasks = tasks.filter(task => task.state === state);
    tasks.sort((left, right) => right.createdAt.localeCompare(left.createdAt) || left.id.localeCompare(right.id));
    if (url.searchParams.get('grouped') === '1') {
      const keys = new Set(tasks.map(task => task.publication ? `${task.publication.id}:${task.clientId}` : task.id));
      const page = new Set([...keys].slice(0, limit));
      sendJson(response, 200, { tasks: tasks.filter(task => page.has(task.publication ? `${task.publication.id}:${task.clientId}` : task.id)), total: keys.size });
    } else sendJson(response, 200, { tasks: tasks.slice(0, limit), total: tasks.length });
  }

  async createTask(request: IncomingMessage) {
    const value = await readJson(request, limits.maxTaskBytes + 128 * 1024);
    if (!isRecord(value)) throw errors.badRequest('Task body must be an object');
    const clientIds = value.clientIds;
    if (!Array.isArray(clientIds) || clientIds.some(item => typeof item !== 'string')) {
      throw errors.badRequest('clientIds must be an array of strings');
    }
    if (value.cases !== undefined) {
      if (value.flowSha256 !== undefined || value.steps !== undefined || value.inputs !== undefined) {
        throw errors.badRequest('cases cannot be combined with steps, flowSha256 or shared inputs');
      }
      const policy = value.failurePolicy ?? 'continue';
      if (policy !== 'continue' && policy !== 'stop') throw errors.badRequest('Invalid failurePolicy');
      if (!Array.isArray(value.cases) || value.cases.length < 1 || value.cases.length > limits.maxTaskSteps) {
        throw errors.badRequest(`Select 1 to ${limits.maxTaskSteps} workflows`);
      }
      const steps = validateSteps(value.cases.map((item, i) => {
        const flow = isRecord(item) && typeof item.flowSha256 === 'string' && this.store.flowFor(item.flowSha256);
        if (!flow) throw errors.badRequest(`Case ${i + 1} must reference a workflow in the server library`);
        return { id: `case-${i + 1}`, kind: 'flow', flowId: flow.id, flowSha256: flow.sha256,
          name: flow.name, inputs: item.inputs, dryRun: value.dryRun };
      }));
      const tasks = await this.tasks.create(clientIds as string[], steps, text(value.name, 'name', limits.maxNameLength),
        bool(value.queueOnly, 'queueOnly') ?? false, policy);
      return { publicationId: tasks[0].publication!.id, tasks };
    }
    let steps;
    if (value.flowSha256 !== undefined) {
      const record = typeof value.flowSha256 === 'string' ? this.store.flowFor(value.flowSha256) : undefined;
      if (!record) throw errors.badRequest('flowSha256 must name a workflow in the server library');
      const flowId = value.flowId === undefined ? record.id : value.flowId;
      steps = validateSteps([{
        id: 'flow',
        kind: 'flow',
        name: record.name,
        flowId,
        flowSha256: record.sha256,
        ...(value.inputs === undefined ? {} : { inputs: value.inputs }),
        ...(value.dryRun === undefined ? {} : { dryRun: value.dryRun }),
        ...(value.headed === undefined ? {} : { headed: value.headed }),
      }]);
    } else {
      steps = validateSteps(value.steps);
    }
    const name = text(value.name, 'name', limits.maxNameLength);
    const queueOnly = bool(value.queueOnly, 'queueOnly') ?? false;
    const tasks = await this.tasks.create(clientIds as string[], steps, name, queueOnly);
    return { tasks };
  }

  taskDetail(response: ServerResponse, taskId: string) {
    const task = this.taskById(taskId);
    sendJson(response, 200, {
      task,
      client: this.tasks.clientView(this.clientById(task.clientId)),
      hasLog: existsSync(this.store.taskLogPath(task.id)),
    });
  }

  async taskEvents(response: ServerResponse, taskId: string, url: URL) {
    const afterText = url.searchParams.get('after');
    const limitText = url.searchParams.get('limit');
    if (afterText !== null && !/^\d+$/.test(afterText)) throw errors.badRequest('after must be a decimal integer');
    if (limitText !== null && !/^\d+$/.test(limitText)) throw errors.badRequest('limit must be a decimal integer');
    const result = await this.tasks.eventHistory(taskId,
      afterText === null ? undefined : Number(afterText),
      limitText === null ? undefined : Number(limitText));
    sendJson(response, 200, result);
  }

  async taskReport(response: ServerResponse, taskId: string) {
    const task = this.taskById(taskId);
    await this.results.download(task, response);
  }

  async taskViewer(response: ServerResponse, taskId: string) {
    const task = this.taskById(taskId);
    await this.results.viewer(task, response);
  }

  async taskLog(response: ServerResponse, taskId: string) {
    const task = this.taskById(taskId);
    let body: Uint8Array;
    try {
      body = await readFile(this.store.taskLogPath(task.id));
    } catch {
      throw errors.notFound('No execution log has been uploaded for this task');
    }
    response.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': String(body.length),
      'Content-Disposition': attachmentDisposition(`${task.id}.log`),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    response.end(body);
  }

  async deleteTask(taskId: string) {
    await this.tasks.remove(taskId);
    await this.flows.prune();
    return { deleted: taskId };
  }

  async deleteFinishedTasks(clientId: string) {
    const result = await this.tasks.removeFinished(clientId);
    await this.flows.prune();
    return result;
  }

  async patchTask(taskId: string, request: IncomingMessage) {
    const value = await readJson(request, limits.maxTaskBytes + 128 * 1024);
    if (!isRecord(value)) throw errors.badRequest('Task patch must be an object');
    if (!Number.isInteger(value.revision)) throw errors.badRequest('revision is required');
    const body: AdminTaskPatchRequest = { revision: value.revision as number };
    const name = text(value.name, 'name', limits.maxNameLength);
    if (name !== undefined) body.name = name;
    if (value.steps !== undefined) {
      if (!Array.isArray(value.steps)) throw errors.badRequest('steps must be an array');
      body.steps = value.steps as AdminTaskPatchRequest['steps'];
    }
    if (value.appendSteps !== undefined) {
      if (!Array.isArray(value.appendSteps)) throw errors.badRequest('appendSteps must be an array');
      body.appendSteps = value.appendSteps as AdminTaskPatchRequest['steps'];
    }
    const task = await this.tasks.patch(taskId, body);
    return { task };
  }

  async taskAction(taskId: string, action: string, request: IncomingMessage) {
    if (action === 'cancel') {
      let reason: string | undefined;
      const raw = await readJson(request, 16 * 1024).catch(() => undefined);
      if (isRecord(raw)) reason = text(raw.reason, 'reason', 512);
      const task = await this.tasks.cancel(taskId, reason);
      return { task };
    }
    if (action === 'pause') return { task: await this.tasks.pause(taskId) };
    if (action === 'resume') return { task: await this.tasks.resume(taskId) };
    throw errors.notFound('Unknown task action');
  }

  stream(request: IncomingMessage, response: ServerResponse) {
    this.hub.openAdmin(response);
  }

  listReleases(response: ServerResponse) {
    sendJson(response, 200, { releases: this.releases.list() });
  }

  async createRelease(request: IncomingMessage) {
    const value = await readJson(request, 128 * 1024);
    const release = this.releases.create(value);
    await this.store.persist();
    this.broadcast('release.updated', { releaseId: release.id });
    return release;
  }

  async uploadReleaseArtifact(releaseId: string, request: IncomingMessage) {
    const release = this.releaseById(releaseId);
    const uploaded = await this.releases.uploadArtifact(release, request);
    this.broadcast('release.updated', { releaseId: uploaded.id });
    if (uploaded.state === 'ready') {
      for (const client of this.store.state.clients) {
        if (!this.hub.isAgentConnected(client.id)) continue;
        const platform = client.os === 'windows' ? 'windows' : client.os === 'linux' ? 'linux' : 'macos';
        const arch = client.arch === 'x64' ? 'x64' : client.arch === 'universal' ? 'universal' : 'arm64';
        const manifest = this.releases.manifest(client.version, platform, arch, uploaded.channel);
        if (manifest.available && manifest.latest) {
          this.hub.sendAgent(client.id, {
            seq: Date.now(), type: 'release.available', at: new Date().toISOString(), release: manifest.latest,
          });
        }
      }
    }
    return uploaded;
  }

  async downloadReleaseArtifact(response: ServerResponse, releaseId: string) {
    const release = this.releaseById(releaseId);
    const { path, bytes } = await this.releases.artifact(release);
    response.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(bytes),
      'Content-Disposition': `attachment; filename="${release.filename}"`,
      'X-Content-Type-Options': 'nosniff',
    });
    await pipeline(createReadStream(path), response);
  }

  async deleteRelease(releaseId: string) {
    const release = this.releaseById(releaseId);
    await this.releases.remove(release);
    this.broadcast('release.updated', { releaseId });
    return { removed: true };
  }

  async deleteFlow(sha256: string) {
    if (!sha256Pattern.test(sha256)) throw errors.badRequest('Invalid flow digest');
    await this.flows.remove(sha256);
    this.broadcast('flow.updated', { flowSha256: sha256 });
    return { removed: true };
  }
}
