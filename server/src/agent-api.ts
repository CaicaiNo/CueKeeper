import { randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  AgentEvent, AgentHello, AgentSettings, AgentSyncRequest, AgentSyncResponse, Arch, ClientRecord,
  EnrollRequest, EnrollResponse, Platform, ReleaseChannel, UpdateManifest,
} from '../../shared/src/protocol.js';
import { idPattern, limits, paths, protocolVersion, sha256Pattern } from '../../shared/src/protocol.js';
import type { ServerConfig } from './server-config.js';
import { hashToken } from './server-config.js';
import { writeFileAtomic } from './server-store.js';
import type { ServerStore, StoredClientRecord } from './server-store.js';
import type { Hub } from './hub.js';
import type { TaskService } from './task-service.js';
import type { FlowService } from './flow-service.js';
import type { ReleaseService } from './release-service.js';
import type { ResultService } from './result-service.js';
import { attachmentDisposition, errors, isRecord, readBody, readJson, sendJson } from './http.js';

const eventTypes = new Set([
  'task.started', 'task.progress', 'step.started', 'step.output', 'flow.step',
  'step.finished', 'task.finished',
]);

function text(value: unknown, field: string, max: number, required = false) {
  if (value === undefined && !required) return undefined;
  if (typeof value !== 'string' || (required && !value) || value.length > max) {
    throw errors.badRequest(`${field} must be a string of at most ${max} characters`);
  }
  return value;
}

function stringList(value: unknown, field: string) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 32 || value.some(item => typeof item !== 'string' || item.length > 256)) {
    throw errors.badRequest(`${field} must be an array of at most 32 strings`);
  }
  return value as string[];
}

export interface AgentContext {
  client: StoredClientRecord;
}

export class AgentApi {
  private readonly configTokenClients = new Map<string, string>();

  constructor(
    private readonly config: ServerConfig,
    private readonly store: ServerStore,
    private readonly hub: Hub,
    private readonly tasks: TaskService,
    private readonly flows: FlowService,
    private readonly releases: ReleaseService,
    private readonly results: ResultService,
  ) {
    for (const agent of config.agents) this.configTokenClients.set(agent.tokenSha256, agent.id);
  }

  /** Seed configured agents so a pre-provisioned token can connect immediately. */
  async seedConfiguredAgents() {
    let changed = false;
    for (const agent of this.config.agents) {
      const existing = this.store.clientFor(agent.id);
      if (existing) {
        if (existing.tokenSha256 !== agent.tokenSha256 || (agent.name && existing.name !== agent.name) ||
            (agent.labels && JSON.stringify(existing.labels ?? []) !== JSON.stringify(agent.labels))) {
          existing.tokenSha256 = agent.tokenSha256;
          existing.name = agent.name ?? existing.name;
          existing.labels = agent.labels ?? existing.labels;
          changed = true;
        }
        continue;
      }
      const now = new Date().toISOString();
      this.store.addClient({
        id: agent.id,
        name: agent.name ?? agent.id,
        status: 'offline',
        enrolledAt: now,
        tokenSha256: agent.tokenSha256,
        labels: agent.labels ?? [],
        flows: [],
      });
      changed = true;
    }
    if (changed) await this.store.persist();
  }

  authenticate(request: IncomingMessage): AgentContext {
    const header = request.headers.authorization;
    const match = typeof header === 'string' ? /^Bearer (\S+)$/.exec(header) : null;
    if (!match) throw errors.unauthenticated();
    const digest = hashToken(match[1]);
    const client = this.store.clientForToken(digest);
    if (!client) throw errors.unauthenticated('The agent token is not valid');
    if (client.status === 'disabled') throw errors.forbidden('This client is disabled by the administrator');
    return { client };
  }

  async enroll(request: IncomingMessage): Promise<EnrollResponse> {
    const header = request.headers.authorization;
    const match = typeof header === 'string' ? /^Bearer (\S+)$/.exec(header) : null;
    if (!match) throw errors.unauthenticated();
    const digest = hashToken(match[1]);
    const enrollment = this.config.enrollment.find(item => item.tokenSha256 === digest);
    if (!enrollment) throw errors.unauthenticated('The enrollment token is not valid');
    const value = await readJson(request, 64 * 1024);
    if (!isRecord(value)) throw errors.badRequest('Enrollment body must be an object');
    const name = text(value.name, 'name', limits.maxNameLength, true) as string;
    const token = randomBytes(32).toString('base64url');
    const clientId = `cli_${randomBytes(10).toString('hex')}`;
    const now = new Date().toISOString();
    const client: StoredClientRecord = {
      id: clientId,
      name,
      status: 'offline',
      enrolledAt: now,
      tokenSha256: hashToken(token),
      flows: [],
    };
    const hostname = text(value.hostname, 'hostname', 256);
    const os = text(value.os, 'os', 64);
    const arch = text(value.arch, 'arch', 64);
    const version = text(value.version, 'version', 64);
    const capabilities = stringList(value.capabilities, 'capabilities');
    const labels = stringList(value.labels, 'labels');
    if (hostname !== undefined) client.hostname = hostname;
    if (os !== undefined) client.os = os;
    if (arch !== undefined) client.arch = arch;
    if (version !== undefined) client.version = version;
    if (capabilities !== undefined) client.capabilities = capabilities;
    if (labels !== undefined) client.labels = labels;
    this.store.addClient(client);
    await this.store.persist();
    this.hub.broadcastAdmin({
      type: 'client.updated', at: now, clientId: client.id,
    });
    return { protocol: protocolVersion, clientId, token, serverTime: now };
  }

  private updateClient(client: StoredClientRecord, value: AgentSyncRequest) {
    const now = new Date().toISOString();
    const hostname = text(value.hostname, 'hostname', 256);
    const os = text(value.os, 'os', 64);
    const arch = text(value.arch, 'arch', 64);
    const version = text(value.version, 'version', 64);
    const capabilities = stringList(value.capabilities, 'capabilities');
    if (hostname !== undefined) client.hostname = hostname;
    if (os !== undefined) client.os = os;
    if (arch !== undefined) client.arch = arch;
    if (version !== undefined) client.version = version;
    if (capabilities !== undefined) client.capabilities = capabilities;
    client.lastSeenAt = now;
    if (client.status !== 'disabled') client.status = 'online';
  }

  private settings(): AgentSettings {
    return this.tasks.settingsView();
  }

  private updateFor(version: string | undefined, client: StoredClientRecord): UpdateManifest {
    const platform = (client.os === 'windows' ? 'windows' : client.os === 'linux' ? 'linux' : 'macos') as Platform;
    const arch = (client.arch === 'x64' ? 'x64' : client.arch === 'universal' ? 'universal' : 'arm64') as Arch;
    return this.releases.manifest(version ?? client.version, platform, arch,
      this.config.settings.releaseChannel as ReleaseChannel);
  }

  private tasksFor(client: StoredClientRecord) {
    return this.store.tasksForClient(client.id)
      .filter(task => task.state !== 'passed' && task.state !== 'failed' && task.state !== 'blocked' &&
        task.state !== 'cancelled' && task.state !== 'interrupted' && task.state !== 'skipped')
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
  }

  async sync(request: IncomingMessage, client: StoredClientRecord): Promise<AgentSyncResponse> {
    const value = await readJson(request, limits.maxFlowBytes);
    if (!isRecord(value)) throw errors.badRequest('Sync body must be an object');
    this.updateClient(client, value as AgentSyncRequest);
    // Flow documents are uploaded only when the admin selects them; a sync
    // just refreshes the inventory (and prunes stale library entries).
    await this.flows.sync(client, value.flows ?? []);
    for (const task of this.tasksFor(client)) {
      if (task.state === 'queued') await this.tasks.dispatchNext(client.id);
    }
    await this.store.persist();
    this.hub.broadcastAdmin({ type: 'client.updated', at: new Date().toISOString(), clientId: client.id });
    return {
      protocol: protocolVersion,
      serverTime: new Date().toISOString(),
      client: this.tasks.clientView(client),
      tasks: this.tasksFor(client),
      missingFlows: [],
      settings: this.settings(),
      update: this.updateFor(client.version, client),
    };
  }

  async stream(request: IncomingMessage, response: ServerResponse, client: StoredClientRecord) {
    const now = new Date().toISOString();
    if (client.status !== 'disabled') client.status = 'online';
    client.lastSeenAt = now;
    client.connectedAt = now;
    client.disconnectedAt = undefined;
    await this.store.persist();
    const connection = this.hub.openAgent(client.id, response);
    const hello: AgentHello = {
      protocol: protocolVersion,
      serverTime: now,
      client: this.tasks.clientView(client),
      tasks: this.tasksFor(client),
      settings: this.settings(),
      update: this.updateFor(client.version, client),
    };
    connection.write('hello', hello);
    this.hub.broadcastAdmin({ type: 'client.online', at: now, clientId: client.id });
    await this.tasks.dispatchNext(client.id);
  }

  async events(request: IncomingMessage, client: StoredClientRecord) {
    const body = await readBody(request, limits.maxEventBytes);
    let value: unknown;
    try {
      value = JSON.parse(Buffer.from(body).toString('utf8')) as unknown;
    } catch {
      throw errors.badRequest('Request body is not valid JSON');
    }
    if (!isRecord(value)) throw errors.badRequest('Event batch must be an object');
    const raw = value.events ?? [];
    if (!Array.isArray(raw)) throw errors.badRequest('events must be an array');
    const events: AgentEvent[] = raw.map((event, index) => {
      if (!isRecord(event)) throw errors.badRequest(`events[${index}] must be an object`);
      if (typeof event.type !== 'string' || !eventTypes.has(event.type)) {
        throw errors.badRequest(`events[${index}].type is invalid`);
      }
      if (typeof event.taskId !== 'string' || !idPattern.test(event.taskId)) {
        throw errors.badRequest(`events[${index}].taskId is invalid`);
      }
      if (!Number.isInteger(event.seq) || (event.seq as number) < 1) {
        throw errors.badRequest(`events[${index}].seq is invalid`);
      }
      if (!Number.isInteger(event.revision) || (event.revision as number) < 0) {
        throw errors.badRequest(`events[${index}].revision is invalid`);
      }
      if (typeof event.at !== 'string' || Number.isNaN(Date.parse(event.at))) {
        throw errors.badRequest(`events[${index}].at is invalid`);
      }
      if (event.type === 'step.output') {
        if (event.stream !== 'stdout' && event.stream !== 'stderr') {
          throw errors.badRequest(`events[${index}].stream is invalid`);
        }
        if (typeof event.text !== 'string' || event.text.length > limits.maxShellOutputBytes) {
          throw errors.badRequest(`events[${index}].text exceeds ${limits.maxShellOutputBytes} characters`);
        }
      }
      if (event.type === 'step.finished') {
        const states = new Set(['passed', 'failed', 'blocked', 'skipped', 'cancelled', 'interrupted']);
        if (typeof event.state !== 'string' || !states.has(event.state)) {
          throw errors.badRequest(`events[${index}].state is invalid`);
        }
        for (const key of ['stdout', 'stderr']) {
          if (event[key] !== undefined && (typeof event[key] !== 'string' ||
              event[key].length > limits.maxShellOutputBytes)) {
            throw errors.badRequest(`events[${index}].${key} exceeds ${limits.maxShellOutputBytes} characters`);
          }
        }
      }
      if (event.type === 'task.finished') {
        const states = new Set(['passed', 'failed', 'blocked', 'cancelled', 'interrupted']);
        if (typeof event.state !== 'string' || !states.has(event.state)) {
          throw errors.badRequest(`events[${index}].state is invalid`);
        }
      }
      if (event.type === 'flow.step') {
        if (!isRecord(event.entry) || JSON.stringify(event.entry).length > 16_384) {
          throw errors.badRequest(`events[${index}].entry is invalid`);
        }
      }
      return event as unknown as AgentEvent;
    });
    // Event batches can arrive concurrently (a retry overlapping a progress
    // flush). Serialize them so the per-task lastAgentSeq check is atomic.
    const result = await this.store.locked(() => this.tasks.applyEvents(client, events));
    this.hub.broadcastAdmin({ type: 'client.updated', at: new Date().toISOString(), clientId: client.id });
    return { protocol: protocolVersion, ...result, serverTime: new Date().toISOString() };
  }

  async uploadFlow(request: IncomingMessage, client: StoredClientRecord, sha256: string) {
    if (!sha256Pattern.test(sha256)) throw errors.badRequest('The flow digest is invalid');
    const body = await readBody(request, limits.maxFlowBytes);
    const record = await this.flows.upload(client, sha256, body);
    this.hub.broadcastAdmin({
      type: 'flow.updated', at: new Date().toISOString(), clientId: client.id, flowSha256: sha256,
    });
    return record;
  }

  async uploadLog(request: IncomingMessage, client: StoredClientRecord, taskId: string) {
    if (!idPattern.test(taskId)) throw errors.badRequest('Invalid task id');
    const task = this.store.taskFor(taskId);
    if (!task) throw errors.notFound('Unknown task');
    if (task.clientId !== client.id) throw errors.forbidden('The task belongs to another client');
    const body = await readBody(request, limits.maxTaskLogBytes);
    await mkdir(this.store.taskResultDir(taskId), { recursive: true, mode: 0o700 });
    await writeFileAtomic(this.store.taskLogPath(taskId), body);
    this.hub.broadcastAdmin({
      type: 'task.updated', at: new Date().toISOString(), taskId: task.id, clientId: client.id,
      task, hasLog: true,
    });
    return { bytes: body.length };
  }

  async uploadReport(request: IncomingMessage, client: StoredClientRecord, taskId: string) {
    if (!idPattern.test(taskId)) throw errors.badRequest('Invalid task id');
    const task = this.store.taskFor(taskId);
    if (!task) throw errors.notFound('Unknown task');
    if (task.clientId !== client.id) throw errors.forbidden('The task belongs to another client');
    return this.results.upload(task, request);
  }

  async downloadFlow(response: ServerResponse, sha256: string) {
    const { flow, raw } = await this.flows.read(sha256);
    response.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(Buffer.byteLength(raw)),
      'Content-Disposition': attachmentDisposition(`${flow.name}.flow.json`),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    response.end(raw);
  }

  async update(response: ServerResponse, url: URL, client: StoredClientRecord) {
    const platform = url.searchParams.get('platform') ?? (client.os === 'windows' ? 'windows' :
      client.os === 'linux' ? 'linux' : 'macos');
    const arch = url.searchParams.get('arch') ?? (client.arch === 'x64' ? 'x64' : 'arm64');
    const channel = url.searchParams.get('channel') ?? this.config.settings.releaseChannel;
    if (platform !== 'macos' && platform !== 'windows' && platform !== 'linux') {
      throw errors.badRequest('platform is invalid');
    }
    if (arch !== 'arm64' && arch !== 'x64' && arch !== 'universal') throw errors.badRequest('arch is invalid');
    if (channel !== 'stable' && channel !== 'beta' && channel !== 'canary') {
      throw errors.badRequest('channel is invalid');
    }
    const manifest = this.releases.manifest(url.searchParams.get('version') ?? client.version,
      platform, arch, channel);
    sendJson(response, 200, manifest);
  }

  async artifact(request: IncomingMessage, response: ServerResponse, releaseId: string) {
    if (!idPattern.test(releaseId)) throw errors.badRequest('Invalid release id');
    const release = this.store.releaseFor(releaseId);
    if (!release) throw errors.notFound('Unknown release');
    const { path, bytes } = await this.releases.artifact(release);
    response.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(bytes),
      'Content-Disposition': `attachment; filename="${release.filename}"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Release-Sha256': release.sha256,
    });
    const { createReadStream } = await import('node:fs');
    const { pipeline } = await import('node:stream/promises');
    await pipeline(createReadStream(path), response);
  }
}
