import { hostname, arch as osArch, platform } from 'node:os';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  AgentEvent, AgentHello, AgentHttpRequest, AgentHttpResponse, AgentSettings, AgentSyncResponse, ServerEvent,
  TaskRecord, UpdateManifest,
} from '@cuekeeper/shared/protocol';
import { limits } from '@cuekeeper/shared/protocol';
import { AgentApiError, AgentHttp } from './client.js';
import type { AgentConfig } from './config.js';
import { readAgentConfig, writeAgentConfig, defaultFlowsDir, defaultAgentConfigPath } from './config.js';
import { scanFlowInventory, uploadMissingFlows } from './flows.js';
import { sha256Hex } from './flows.js';
import { TaskRunner } from './runner.js';
import { buildInfo } from '../version.js';

type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

const defaultSleep: Sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason);
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => {
    clearTimeout(timer);
    reject(signal.reason);
  }, { once: true });
});

export interface AgentRuntimeOptions {
  config: AgentConfig;
  configPath?: string;
  allowShell?: boolean;
  flowsDir?: string;
  autoUpdate?: boolean;
  /** Local workbench origin for the server's mirrored view (loopback only). */
  workbenchUrl?: string;
  http?: AgentHttp;
  sleep?: Sleep;
  /** Local copy of every workflow report, kept after upload for recovery. */
  reportDir?: string;
  /** Upload attempts per report before it is left for manual recovery. */
  reportUploadAttempts?: number;
  runner?: (task: TaskRecord, allowShell: boolean) => TaskRunner;
  log?: (level: 'info' | 'warn', message: string) => void;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  signal?: AbortSignal;
  /** Test seam: receives every server event before normal handling. */
  onServerEvent?: (event: string, data: unknown) => void;
}

export interface AgentStatus {
  clientId: string;
  server: string;
  name: string;
  lastSyncAt?: string;
  version: string;
  allowShell: boolean;
  flowsDir: string;
  lastUpdate?: AgentConfig['lastUpdate'];
}

export interface UpdateResult {
  manifest: UpdateManifest;
  downloaded?: { path: string; sha256: string; bytes: number };
}

export class AgentRuntime {
  readonly http: AgentHttp;
  private readonly sleep: Sleep;
  private settings: AgentSettings | undefined;
  private active?: { runner: TaskRunner; task: TaskRecord };
  private heartbeat?: NodeJS.Timeout;
  private updateTimer?: NodeJS.Timeout;
  private syncTimer?: NodeJS.Timeout;
  private reconnectAttempt = 0;
  private connectedSinceHello = false;
  private stopped = false;
  private readonly log: (level: 'info' | 'warn', message: string) => void;
  private readonly flowsDir: string;
  private readonly allowShell: boolean;
  private readonly configPath: string;
  private readonly reportDir: string;
  private readonly workbenchUrl?: string;

  constructor(private readonly options: AgentRuntimeOptions) {
    this.http = options.http ?? new AgentHttp({ server: options.config.server, token: options.config.token });
    this.sleep = options.sleep ?? defaultSleep;
    this.log = options.log ?? ((level, message) => {
      process.stderr.write(`${level === 'warn' ? 'warn' : 'agent'}: ${message}\n`);
    });
    this.flowsDir = options.flowsDir ?? options.config.flowsDir ?? defaultFlowsDir();
    this.allowShell = options.allowShell === true;
    this.configPath = options.configPath ?? defaultAgentConfigPath();
    this.reportDir = options.reportDir ?? join(this.configHome, 'agent-reports');
    this.workbenchUrl = options.workbenchUrl?.replace(/\/+$/, '');
  }

  status(): AgentStatus {
    return {
      clientId: this.options.config.clientId,
      server: this.options.config.server,
      name: this.options.config.name,
      lastSyncAt: this.options.config.lastSyncAt,
      version: process.env.CUEKEEPER_AGENT_VERSION ?? buildInfo().version,
      allowShell: this.allowShell,
      flowsDir: this.flowsDir,
      ...(this.options.config.lastUpdate === undefined ? {} : { lastUpdate: this.options.config.lastUpdate }),
    };
  }

  async start(signal: AbortSignal): Promise<void> {
    this.stopped = false;
    let delay = this.options.reconnectBaseMs ?? 1_000;
    for (;;) {
      if (signal.aborted || this.stopped) return;
      try {
        await this.sync(signal);
        await this.connect(signal);
        // A clean stream close is still a disconnect; use the base delay again.
        this.reconnectAttempt = 0;
        delay = this.options.reconnectBaseMs ?? 1_000;
      } catch (error) {
        if (signal.aborted || this.stopped) return;
        this.log('warn', `agent connection failed: ${error instanceof Error ? error.message : String(error)}`);
        if (this.connectedSinceHello) {
          // A hello proved the server reachable; a later close starts over at
          // the base delay instead of inheriting an old failure streak.
          delay = this.options.reconnectBaseMs ?? 1_000;
          this.connectedSinceHello = false;
        } else {
          this.reconnectAttempt += 1;
          delay = Math.min(this.options.reconnectMaxMs ?? 30_000, delay * 2);
        }
      } finally {
        this.clearHeartbeat();
        this.clearUpdateTimer();
      }
      await this.sleep(delay, signal).catch(() => undefined);
    }
  }

  stop(): void {
    this.stopped = true;
    this.clearHeartbeat();
    this.clearUpdateTimer();
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = undefined;
    this.active?.runner.cancel('Agent stopped');
  }

  async sync(signal?: AbortSignal): Promise<AgentSyncResponse> {
    const inventory = await scanFlowInventory(this.flowsDir);
    for (const warning of inventory.warnings) this.log('warn', warning);
    const version = process.env.CUEKEEPER_AGENT_VERSION ?? buildInfo().version;
    const response = await this.http.sync({
      version,
      hostname: hostname(),
      os: platform(),
      arch: osArch(),
      capabilities: ['replay', 'shell', 'agent'],
      flows: inventory.summaries,
    });
    signal?.throwIfAborted();
    this.settings = response.settings;
    this.startUpdateTimer(response.settings.updateCheckIntervalMs, signal);
    this.options.config.lastSyncAt = new Date().toISOString();
    this.options.config.lastVersion = version;
    await writeAgentConfig(this.options.config, this.configPath).catch(() => undefined);
    if (response.update.available && this.options.autoUpdate) {
      await this.applyUpdate(response.update, signal);
    } else if (response.update.available) {
      this.log('info', `update ${response.update.latest?.version ?? ''} is available; run cuekeeper agent update`);
    }
    await this.acceptTasks(response.tasks, signal);
    return response;
  }

  /** Check and optionally download an update. Never replaces the running app. */
  async checkUpdate(download: boolean, signal?: AbortSignal): Promise<UpdateResult> {
    const manifest = await this.http.update({
      version: process.env.CUEKEEPER_AGENT_VERSION ?? buildInfo().version,
      platform: platform(),
      arch: osArch(),
      channel: 'stable',
    });
    if (!download || !manifest.available || !manifest.latest) return { manifest };
    return this.applyUpdate(manifest, signal, true);
  }

  private async applyUpdate(manifest: UpdateManifest, signal?: AbortSignal, force = false): Promise<UpdateResult> {
    const latest = manifest.latest;
    if (!latest) return { manifest };
    if (!force && !this.options.autoUpdate) return { manifest };
    const bytes = await this.http.downloadArtifact(latest.url, signal);
    signal?.throwIfAborted();
    if (bytes.byteLength !== latest.bytes || sha256Hex(bytes) !== latest.sha256) {
      throw new Error(`Update ${latest.version} failed its size/SHA-256 verification`);
    }
    const directory = join(this.configHome, 'updates');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, latest.sha256);
    await writeFile(path, bytes, { mode: 0o600 });
    this.options.config.lastUpdate = {
      version: latest.version, sha256: latest.sha256, path, at: new Date().toISOString(),
    };
    await writeAgentConfig(this.options.config, this.configPath).catch(() => undefined);
    if (latest.mandatory) this.log('warn', `mandatory update ${latest.version} downloaded; the app was not replaced`);
    else this.log('info', `update ${latest.version} downloaded and verified`);
    return { manifest, downloaded: { path, sha256: latest.sha256, bytes: bytes.byteLength } };
  }

  private get configHome(): string {
    return join(process.env.HOME ?? '', '.cuekeeper');
  }

  private async acceptTasks(tasks: readonly TaskRecord[], signal?: AbortSignal): Promise<void> {
    if (!tasks.length) {
      // A hello/task.finished may leave a task queued; a sync is cheap and the
      // server dispatches it on the next sync.
      return;
    }
    const next = tasks.find(task => task.state === 'assigned' || task.state === 'running' || task.state === 'paused');
    if (!next) return;
    if (this.active && this.active.task.id === next.id) {
      this.active.runner.update(next);
      if (next.state === 'paused') this.active.runner.pause();
      return;
    }
    if (this.active) {
      this.log('warn', `task ${next.id} arrived while ${this.active.task.id} is still active; keeping the current task`);
      return;
    }
    const runner = this.options.runner?.(next, this.allowShell && this.settings?.allowShell !== false) ??
      new TaskRunner(next, {
        http: this.http, workRoot: join(this.configHome, 'agent-work'), allowShell: this.allowShell && this.settings?.allowShell !== false,
        ...(this.options.sleep === undefined ? {} : { sleep: this.options.sleep }),
      });
    if (next.state === 'paused') runner.pause();
    this.active = { runner, task: next };
    void runner.run().then(async () => {
      this.active = undefined;
      await this.uploadTaskLog(runner, next);
      await this.uploadReport(runner, next);
      await this.sync(signal).catch(() => undefined);
    }, async error => {
      this.log('warn', `task ${next.id} stopped: ${error instanceof Error ? error.message : String(error)}`);
      this.active = undefined;
    });
  }

  /** Upload the runner's plain-text execution log, if it captured anything. */
  private async uploadTaskLog(runner: TaskRunner, task: TaskRecord): Promise<void> {
    const log = typeof runner.logText === 'function' ? runner.logText() : undefined;
    if (!log) return;
    try {
      await this.http.uploadLog(task.id, log);
    } catch (error) {
      this.log('warn', `log upload for ${task.id} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Upload a workflow report after its task finishes. The report is written
   * locally first, then retried on transient failures; a failed upload never
   * reruns the task and the local copy stays available for recovery.
   */
  private async uploadReport(runner: TaskRunner, task: TaskRecord): Promise<void> {
    const report = typeof runner.report === 'function' ? runner.report() : undefined;
    if (!report) return;
    if (task.flowHash !== undefined && report.flowSha256 !== task.flowHash) {
      this.log('warn', `report for ${task.id} belongs to another workflow; not uploaded`);
      return;
    }
    const kept = await this.keepReport(task.id, report.body);
    const attempts = Math.max(1, Math.min(10, this.options.reportUploadAttempts ?? 4));
    let attempt = 0;
    let lastError: unknown;
    while (attempt < attempts) {
      attempt += 1;
      try {
        await this.http.uploadReport(task.id, report.body);
        return;
      } catch (error) {
        lastError = error;
        const retryable = !(error instanceof AgentApiError) || error.retryable;
        if (!retryable || attempt >= attempts) break;
        await this.sleep(Math.min(5_000, 250 * 2 ** (attempt - 1))).catch(() => undefined);
      }
    }
    const reason = lastError instanceof Error ? lastError.message : String(lastError);
    this.log('warn',
      `report upload for ${task.id} failed after ${attempt} attempt(s)${kept ? ' and was kept locally' : ''}: ${reason}`);
  }

  /** A private, task-addressed copy of the report body. Never log the path. */
  private async keepReport(taskId: string, body: string): Promise<boolean> {
    const safe = taskId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128) ||
      sha256Hex(Buffer.from(taskId)).slice(0, 16);
    try {
      await mkdir(this.reportDir, { recursive: true, mode: 0o700 });
      await writeFile(join(this.reportDir, `${safe}.json`), body, { mode: 0o600 });
      return true;
    } catch (error) {
      // Never log the path or an fs message that may contain it.
      const code = (error as NodeJS.ErrnoException).code ?? 'ERROR';
      this.log('warn', `report for ${taskId} could not be kept locally (${code})`);
      return false;
    }
  }

  private async handleServerEvent(event: string, data: unknown, signal: AbortSignal) {
    this.options.onServerEvent?.(event, data);
    if (event === 'hello') {
      const hello = data as AgentHello;
      this.settings = hello.settings;
      this.reconnectAttempt = 0;
      this.connectedSinceHello = true;
      this.startHeartbeat(hello.settings.heartbeatIntervalMs, signal);
      this.startUpdateTimer(hello.settings.updateCheckIntervalMs, signal);
      await this.acceptTasks(hello.tasks, signal);
      if (hello.update.available && this.options.autoUpdate) await this.applyUpdate(hello.update, signal);
      return;
    }
    if (event === 'task.assigned' || event === 'task.updated') {
      const value = data as { task?: TaskRecord };
      if (!value.task) return;
      if (this.active?.task.id === value.task.id) {
        this.active.runner.update(value.task);
      } else {
        await this.acceptTasks([value.task], signal);
      }
      return;
    }
    if (event === 'task.paused') {
      const value = data as { taskId?: string };
      if (value.taskId && this.active?.task.id === value.taskId) this.active.runner.pause();
      return;
    }
    if (event === 'task.resumed') {
      const value = data as { taskId?: string };
      if (value.taskId && this.active?.task.id === value.taskId) this.active.runner.resume();
      return;
    }
    if (event === 'task.cancelled') {
      const value = data as { taskId?: string; reason?: string };
      if (value.taskId && this.active?.task.id === value.taskId) this.active.runner.cancel(value.reason);
      return;
    }
    if (event === 'flow.sync') {
      await this.sync(signal);
      return;
    }
    if (event === 'release.available') {
      const value = data as { release?: { version?: string; mandatory?: boolean } };
      if (this.options.autoUpdate) {
        await this.checkUpdate(true, signal).catch(error => this.log('warn', `update download failed: ${String(error)}`));
      } else {
        this.log('info', `release ${value.release?.version ?? ''} is available${value.release?.mandatory ? ' (mandatory)' : ''}`);
      }
      return;
    }
    if (event === 'server.notice') {
      const value = data as { level?: string; message?: string };
      if (value.message) this.log(value.level === 'warning' ? 'warn' : 'info', value.message);
      return;
    }
    if (event === 'http.request') {
      const value = data as { request?: AgentHttpRequest };
      if (value.request) void this.forwardWorkbenchRequest(value.request, signal);
      return;
    }
    if (event === 'flow.upload') {
      const value = data as { sha256s?: unknown };
      if (Array.isArray(value.sha256s)) {
        await this.uploadFlows(value.sha256s.filter((sha): sha is string => typeof sha === 'string'));
      }
    }
  }

  /** Upload exactly the workflows the admin selected. */
  private async uploadFlows(sha256s: string[]) {
    if (!sha256s.length) return;
    const inventory = await scanFlowInventory(this.flowsDir);
    for (const warning of inventory.warnings) this.log('warn', warning);
    for (const warning of await uploadMissingFlows(this.http, inventory, sha256s)) {
      this.log('warn', warning);
    }
  }

  /** Workbench operations that only make sense on the client's own machine. */
  private localOnlyPath(path: string): boolean {
    const pathname = path.split('?')[0];
    if (pathname === '/mcp' || pathname === '/api/import' || pathname === '/api/report/export') return true;
    return ['/api/agent/', '/api/guide/', '/api/sudo/', '/api/batch/reveal',
      '/api/batch/alias', '/api/batch/copy', '/api/batch/delete']
      .some(prefix => pathname === prefix || pathname.startsWith(prefix));
  }

  private async forwardWorkbenchRequest(request: AgentHttpRequest, signal: AbortSignal): Promise<void> {
    const respond = (status: number, message: string) => this.http.proxyResponse({
      requestId: request.requestId,
      status,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      bodyBase64: Buffer.from(JSON.stringify({ error: message })).toString('base64'),
    }).catch(() => undefined);
    if (!this.workbenchUrl) {
      await respond(503, 'The workbench is not running on this client');
      return;
    }
    if (typeof request.path !== 'string' || !request.path.startsWith('/') || this.localOnlyPath(request.path)) {
      await respond(403, 'This is client-local configuration and cannot be changed from the server');
      return;
    }
    let target: URL;
    try {
      target = new URL(request.path, `${this.workbenchUrl}/`);
    } catch {
      await respond(400, 'The mirrored path is invalid');
      return;
    }
    const base = new URL(this.workbenchUrl);
    if (target.origin !== base.origin) {
      await respond(403, 'The mirrored path leaves the workbench origin');
      return;
    }
    const body = request.bodyBase64 === undefined ? undefined : Buffer.from(request.bodyBase64, 'base64');
    if (body !== undefined && body.byteLength > limits.maxProxyBodyBytes) {
      await respond(413, 'The mirrored request body is too large');
      return;
    }
    const headers = new Headers();
    for (const name of ['content-type', 'accept', 'x-cuekeeper-workbench', 'x-cuekeeper-mcp']) {
      const value = request.headers?.[name];
      if (typeof value === 'string') headers.set(name, value);
    }
    // The workbench stamps its own origin on POST requests; the browser's
    // origin is the server, so present the loopback origin the client expects.
    headers.set('origin', base.origin);
    try {
      const response = await fetch(target, {
        method: request.method,
        headers,
        ...(body === undefined ? {} : { body }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)]),
      });
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.byteLength > limits.maxProxyBodyBytes * 2) {
        await respond(502, 'The workbench response is too large to mirror');
        return;
      }
      const responseHeaders: Record<string, string> = {};
      const type = response.headers.get('content-type');
      if (type) responseHeaders['content-type'] = type;
      await this.http.proxyResponse({
        requestId: request.requestId,
        status: response.status,
        headers: responseHeaders,
        bodyBase64: bytes.toString('base64'),
      });
      // A save/edit changes the local inventory; refresh it. Reads are POST
      // only because the workbench API is POST-only, so do not treat the
      // status/state polls as mutations.
      const readOnly = new Set(['/api/state', '/api/batch/state', '/api/run/status', '/api/run', '/api/stop']);
      if (request.method !== 'GET' && request.method !== 'HEAD' && response.ok &&
          !readOnly.has(request.path.split('?')[0])) {
        this.scheduleSync(600);
      }
    } catch (error) {
      this.log('warn', `workbench mirror failed: ${error instanceof Error ? error.message : String(error)}`);
      await respond(502, 'The client workbench did not answer');
    }
  }

  private scheduleSync(delayMs: number) {
    if (this.stopped) return;
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => {
      this.syncTimer = undefined;
      void this.sync().catch(error => {
        this.log('warn', `workflow sync failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, delayMs);
    this.syncTimer.unref?.();
  }

  private async connect(signal: AbortSignal): Promise<void> {
    for await (const message of this.http.stream(signal)) {
      signal.throwIfAborted();
      await this.handleServerEvent(message.event, message.data, signal);
    }
    throw new AgentApiError(0, 'SSE_CLOSED', 'The agent stream closed', true);
  }

  private startHeartbeat(intervalMs: number, signal: AbortSignal) {
    this.clearHeartbeat();
    const interval = Math.max(1_000, intervalMs);
    this.heartbeat = setInterval(() => {
      this.http.events([]).catch(() => undefined);
    }, interval);
    this.heartbeat.unref?.();
    signal.addEventListener('abort', () => this.clearHeartbeat(), { once: true });
  }

  private clearHeartbeat() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
  }

  private startUpdateTimer(intervalMs: number, signal?: AbortSignal) {
    this.clearUpdateTimer();
    const interval = Math.max(10_000, intervalMs);
    this.updateTimer = setInterval(() => {
      this.checkUpdate(this.options.autoUpdate === true, signal).then(result => {
        if (result.manifest.available && !this.options.autoUpdate) {
          this.log('info', `update ${result.manifest.latest?.version ?? ''} is available; run cuekeeper agent update`);
        }
      }).catch(error => this.log('warn', `update check failed: ${String(error)}`));
    }, interval);
    this.updateTimer.unref?.();
    signal?.addEventListener('abort', () => this.clearUpdateTimer(), { once: true });
  }

  private clearUpdateTimer() {
    if (this.updateTimer) clearInterval(this.updateTimer);
    this.updateTimer = undefined;
  }
}

/** Enroll a new client and return a ready-to-save configuration. */
export async function enrollAgent(options: {
  server: string;
  enrollmentToken: string;
  name: string;
  configPath?: string;
  flowsDir?: string;
  http?: AgentHttp;
}): Promise<AgentConfig> {
  const http = options.http ?? new AgentHttp({ server: options.server });
  const response = await http.enroll(options.enrollmentToken, {
    name: options.name,
    hostname: hostname(),
    os: platform(),
    arch: osArch(),
    version: process.env.CUEKEEPER_AGENT_VERSION ?? buildInfo().version,
    capabilities: ['replay', 'shell', 'agent'],
  });
  const config: AgentConfig = {
    version: 1, server: options.server, clientId: response.clientId, token: response.token,
    name: options.name, enrolledAt: new Date().toISOString(),
    ...(options.flowsDir === undefined ? {} : { flowsDir: options.flowsDir }),
  };
  await writeAgentConfig(config, options.configPath);
  return config;
}

export async function readStatus(configPath?: string, home?: string): Promise<AgentStatus | undefined> {
  const config = await readAgentConfig(configPath ?? (home === undefined ? undefined : join(home, '.cuekeeper', 'agent.json')));
  if (!config) return undefined;
  return {
    clientId: config.clientId, server: config.server, name: config.name,
    lastSyncAt: config.lastSyncAt, version: process.env.CUEKEEPER_AGENT_VERSION ?? buildInfo().version,
    allowShell: false, flowsDir: config.flowsDir ?? defaultFlowsDir(),
    ...(config.lastUpdate === undefined ? {} : { lastUpdate: config.lastUpdate }),
  };
}
