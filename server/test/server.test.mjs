import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { startServer } from '../dist/server/src/server.js';
import { hashToken, parseServerConfig, ServerConfigError } from '../dist/server/src/server-config.js';

const root = fileURLToPath(new URL('../..', import.meta.url));
const flowBytes = readFileSync(join(root, 'examples', 'textedit.flow.json'));
const flowSha = createHash('sha256').update(flowBytes).digest('hex');
const flow = JSON.parse(flowBytes.toString('utf8'));
const reportBytes = readFileSync(join(root, 'examples', 'textedit.report.json'));

function config(overrides = {}) {
  return parseServerConfig({
    version: 2,
    host: '127.0.0.1',
    port: 8787,
    projects: [{ id: 'p1', name: 'Project one' }],
    tokens: [
      { id: 'admin', tokenSha256: hashToken('admin-token'), scopes: ['admin', 'runs:read', 'runs:write'] },
      { id: 'reader', tokenSha256: hashToken('reader-token'), scopes: ['runs:read'] },
    ],
    enrollment: [{ id: 'enroll', tokenSha256: hashToken('enroll-token') }],
    agents: [
      { id: 'agent-1', name: 'Agent one', tokenSha256: hashToken('agent-token'), labels: ['lab'] },
    ],
    settings: { allowShell: true, heartbeatIntervalMs: 1000 },
    ...overrides,
  });
}

function temporary(t) {
  const directory = mkdtempSync(join(tmpdir(), 'cuekeeper-server-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

async function serverFor(t, options = {}) {
  const data = options.data ?? temporary(t);
  const server = await startServer({ config: options.config ?? config(), dataDir: data, port: 0 });
  t.after(() => server.close());
  return { server, data };
}

async function call(server, path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  let body = options.body;
  if (body !== undefined && !(body instanceof Uint8Array)) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const response = await fetch(`${server.url}${path}`, {
    method: options.method ?? (body === undefined ? 'GET' : 'POST'), headers, body,
  });
  const text = await response.text();
  let value;
  try { value = JSON.parse(text); } catch { value = text; }
  return { status: response.status, body: value, headers: response.headers };
}

class Sse {
  constructor(response) {
    this.reader = response.body.getReader();
    this.decoder = new TextDecoder();
    this.buffer = '';
    this.events = [];
  }

  static async open(server, path, token) {
    const response = await fetch(`${server.url}${path}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' },
    });
    assert.equal(response.status, 200, 'SSE status');
    return new Sse(response);
  }

  async next(type, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const existing = this.events.findIndex(event => event.type === type);
      if (existing >= 0) return this.events.splice(existing, 1)[0];
      const remaining = Math.max(1, deadline - Date.now());
      const read = await Promise.race([
        this.reader.read(),
        new Promise(resolve => setTimeout(() => resolve({ timeout: true }), remaining)),
      ]);
      if (read.timeout) break;
      if (read.done) break;
      this.buffer += this.decoder.decode(read.value, { stream: true });
      let boundary;
      while ((boundary = this.buffer.indexOf('\n\n')) >= 0) {
        const frame = this.buffer.slice(0, boundary);
        this.buffer = this.buffer.slice(boundary + 2);
        let eventType = 'message';
        const data = [];
        for (const line of frame.split('\n')) {
          if (line.startsWith(':')) continue;
          if (line.startsWith('event:')) eventType = line.slice(6).trim();
          else if (line.startsWith('data:')) data.push(line.slice(5).trim());
        }
        if (!data.length) continue;
        this.events.push({ type: eventType, data: JSON.parse(data.join('\n')) });
      }
    }
    throw new Error(`SSE event ${type} not received; got ${this.events.map(event => event.type).join(', ')}`);
  }

  close() {
    void this.reader.cancel().catch(() => undefined);
  }
}

async function syncAgent(server, token, flows = []) {
  return call(server, '/api/v1/agent/sync', {
    token,
    method: 'POST',
    body: { version: '0.1.0', hostname: 'mac.local', os: 'macos', arch: 'arm64', flows },
  });
}

async function uploadFlow(server, token) {
  const response = await fetch(`${server.url}/api/v1/agent/flows/${flowSha}`, {
    method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: flowBytes,
  });
  assert.equal(response.status, 200);
  return response.json();
}

test('parses version 1 and 2 configs and rejects unsafe scopes', () => {
  const legacy = parseServerConfig({
    version: 1,
    projects: [{ id: 'p1' }],
    tokens: [{ id: 'reader', tokenSha256: 'a'.repeat(64), scopes: ['runs:read'] }],
  });
  assert.equal(legacy.version, 2);
  assert.deepEqual(legacy.agents, []);
  assert.equal(legacy.settings.heartbeatIntervalMs, 15_000);
  assert.throws(() => parseServerConfig({
    version: 2,
    projects: [{ id: 'p1' }],
    tokens: [{ id: 'bad', tokenSha256: 'a'.repeat(64), scopes: ['runs:admin'] }],
  }), ServerConfigError);
  assert.throws(() => parseServerConfig({
    version: 2,
    projects: [{ id: 'p1' }],
    tokens: [{ id: 't', token: 'plaintext', scopes: ['runs:read'] }],
  }), ServerConfigError);
});

test('enrollment, sync, flow upload and update manifest', async t => {
  const { server } = await serverFor(t);
  const enrolled = await call(server, '/api/v1/agent/enroll', {
    token: 'enroll-token', method: 'POST',
    body: { name: 'Mac mini', hostname: 'mini.local', os: 'macos', arch: 'arm64', version: '0.1.0' },
  });
  assert.equal(enrolled.status, 200);
  assert.match(enrolled.body.clientId, /^cli_/);
  assert.ok(enrolled.body.token);
  const token = enrolled.body.token;

  const synced = await call(server, '/api/v1/agent/sync', {
    token, method: 'POST',
    body: {
      version: '0.1.0', os: 'macos', arch: 'arm64',
      flows: [{ id: flow.id, name: 'TextEdit', sha256: flowSha, bytes: flowBytes.length,
        updatedAt: '2026-12-04T00:00:00.000Z' }],
    },
  });
  assert.equal(synced.status, 200);
  assert.deepEqual(synced.body.missingFlows, [flowSha]);
  assert.equal(synced.body.client.id, enrolled.body.clientId);

  const uploaded = await uploadFlow(server, token);
  assert.equal(uploaded.sha256, flowSha);
  const flows = await call(server, '/api/v1/admin/flows', { token: 'admin-token' });
  assert.equal(flows.status, 200);
  assert.equal(flows.body.flows.length, 1);
  assert.equal(flows.body.flows[0].sha256, flowSha);

  const downloaded = await fetch(`${server.url}/api/v1/admin/flows/${flowSha}`, {
    headers: { Authorization: 'Bearer admin-token' },
  });
  assert.equal(downloaded.status, 200);
  assert.equal(Buffer.from(await downloaded.arrayBuffer()).toString('utf8'), flowBytes.toString('utf8'));

  const artifacts = temporary(t);
  const artifact = Buffer.from('release-bytes');
  const sha256 = createHash('sha256').update(artifact).digest('hex');
  const created = await call(server, '/api/v1/admin/releases', {
    token: 'admin-token', method: 'POST',
    body: { version: '0.2.0', platform: 'macos', arch: 'arm64', filename: 'cuekeeper-0.2.0.tar.gz',
      bytes: artifact.length, sha256, notes: 'next' },
  });
  assert.equal(created.status, 201);
  const releaseId = created.body.release.id;
  const upload = await fetch(`${server.url}/api/v1/admin/releases/${releaseId}/artifact`, {
    method: 'PUT', headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/octet-stream' },
    body: artifact,
  });
  assert.equal(upload.status, 200);

  const update = await call(server, '/api/v1/agent/update?version=0.1.0&platform=macos&arch=arm64', { token });
  assert.equal(update.status, 200);
  assert.equal(update.body.available, true);
  assert.equal(update.body.latest.sha256, sha256);
  const download = await fetch(`${server.url}${update.body.latest.url}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(download.status, 200);
  assert.equal(Buffer.from(await download.arrayBuffer()).toString('utf8'), 'release-bytes');
  rmSync(artifacts, { recursive: true, force: true });
});

test('assigns a task over SSE, records step results and rejects another agent', async t => {
  const { server } = await serverFor(t);
  await uploadFlow(server, 'agent-token');
  const sse = await Sse.open(server, '/api/v1/agent/stream', 'agent-token');
  t.after(() => sse.close());
  const hello = await sse.next('hello');
  assert.equal(hello.data.protocol, 1);
  const clientId = hello.data.client.id;
  assert.equal(hello.data.client.connected, true);

  const adminSse = await Sse.open(server, '/api/v1/admin/stream', 'admin-token');
  t.after(() => adminSse.close());

  const created = await call(server, '/api/v1/admin/tasks', {
    token: 'admin-token', method: 'POST',
    body: {
      name: 'Smoke', clientIds: [clientId],
      steps: [
        { id: 'f1', kind: 'flow', flowId: flow.id, flowSha256: flowSha },
        { id: 's1', kind: 'shell', command: 'echo hi', timeoutMs: 5000 },
        { id: 'w1', kind: 'wait', durationMs: 100 },
      ],
    },
  });
  assert.equal(created.status, 201);
  const task = created.body.tasks[0];
  assert.equal(task.state, 'assigned');
  const assigned = await sse.next('task.assigned');
  assert.equal(assigned.data.task.id, task.id);
  assert.equal(assigned.data.task.steps[1].command, 'echo hi');

  const now = new Date().toISOString();
  const events = [
    { seq: 1, type: 'task.started', taskId: task.id, revision: 1, at: now },
    { seq: 2, type: 'step.started', taskId: task.id, revision: 1, at: now, stepId: 'f1', index: 0 },
    { seq: 3, type: 'flow.step', taskId: task.id, revision: 1, at: now, stepId: 'f1',
      entry: { id: 'inner-1', kind: 'click', status: 'passed', atMs: 2, durationMs: 3 } },
    { seq: 4, type: 'step.finished', taskId: task.id, revision: 1, at: now, stepId: 'f1', index: 0,
      state: 'passed', durationMs: 40, flowSteps: [{ id: 'inner-1', kind: 'click', status: 'passed' }] },
    { seq: 5, type: 'step.started', taskId: task.id, revision: 1, at: now, stepId: 's1', index: 1 },
    { seq: 6, type: 'step.output', taskId: task.id, revision: 1, at: now, stepId: 's1', stream: 'stdout', text: 'hi\n' },
    { seq: 7, type: 'step.finished', taskId: task.id, revision: 1, at: now, stepId: 's1', index: 1,
      state: 'passed', exitCode: 0, durationMs: 12, stdout: 'hi\n' },
    { seq: 8, type: 'step.started', taskId: task.id, revision: 1, at: now, stepId: 'w1', index: 2 },
    { seq: 9, type: 'step.finished', taskId: task.id, revision: 1, at: now, stepId: 'w1', index: 2,
      state: 'passed', durationMs: 100 },
    { seq: 10, type: 'task.finished', taskId: task.id, revision: 1, at: now, state: 'passed', durationMs: 160 },
  ];
  const applied = await call(server, '/api/v1/agent/events', {
    token: 'agent-token', method: 'POST', body: { events },
  });
  assert.equal(applied.status, 200);
  assert.equal(applied.body.accepted, 10);

  const detail = await call(server, `/api/v1/admin/tasks/${task.id}`, { token: 'admin-token' });
  assert.equal(detail.body.task.state, 'passed');
  assert.deepEqual(detail.body.task.counts, {
    total: 3, passed: 3, failed: 0, blocked: 0, skipped: 0, notCompleted: 0,
  });
  assert.equal(detail.body.task.stepStates[1].stdout, 'hi\n');
  assert.equal(detail.body.task.stepStates[0].flowSteps.length, 1);

  const history = await call(server, `/api/v1/admin/tasks/${task.id}/events`, { token: 'admin-token' });
  assert.ok(history.body.events.length >= 11);
  const taskEvent = await adminSse.next('task.event');
  assert.equal(taskEvent.data.taskId, task.id);

  const duplicate = await call(server, '/api/v1/agent/events', {
    token: 'agent-token', method: 'POST', body: { events: [events[9]] },
  });
  assert.equal(duplicate.body.accepted, 0);

  const enrolled = await call(server, '/api/v1/agent/enroll', {
    token: 'enroll-token', method: 'POST', body: { name: 'Other', os: 'macos', arch: 'arm64' },
  });
  const forbidden = await call(server, '/api/v1/agent/events', {
    token: enrolled.body.token, method: 'POST', body: { events: [events[0]] },
  });
  assert.equal(forbidden.status, 403);
});

test('dispatches one workflow file and collects its report', async t => {
  const { server } = await serverFor(t);
  await uploadFlow(server, 'agent-token');
  const sse = await Sse.open(server, '/api/v1/agent/stream', 'agent-token');
  t.after(() => sse.close());
  const hello = await sse.next('hello');
  const clientId = hello.data.client.id;

  const created = await call(server, '/api/v1/admin/tasks', {
    token: 'admin-token', method: 'POST',
    body: { name: 'Workflow only', clientIds: [clientId], flowSha256: flowSha },
  });
  assert.equal(created.status, 201);
  const task = created.body.tasks[0];
  assert.equal(task.steps.length, 1);
  assert.equal(task.steps[0].kind, 'flow');
  assert.equal(task.steps[0].flowSha256, flowSha);
  assert.equal(task.flowName, flow.id);
  assert.ok(task.flowHash, 'canonical flow hash is stored for report matching');
  await sse.next('task.assigned');

  const now = new Date().toISOString();
  await call(server, '/api/v1/agent/events', {
    token: 'agent-token', method: 'POST',
    body: { events: [
      { seq: 1, type: 'task.started', taskId: task.id, revision: 1, at: now },
      { seq: 2, type: 'step.started', taskId: task.id, revision: 1, at: now, stepId: 'flow', index: 0 },
      { seq: 3, type: 'step.finished', taskId: task.id, revision: 1, at: now, stepId: 'flow', index: 0,
        state: 'passed', durationMs: 20 },
      { seq: 4, type: 'task.finished', taskId: task.id, revision: 1, at: now, state: 'passed' },
    ] },
  });

  const upload = await fetch(`${server.url}/api/v1/agent/tasks/${task.id}/report`, {
    method: 'PUT',
    headers: { Authorization: 'Bearer agent-token', 'Content-Type': 'application/json' },
    body: reportBytes,
  });
  assert.equal(upload.status, 200);
  const uploaded = await upload.json();
  assert.equal(uploaded.result.format, 'json');
  assert.equal(uploaded.result.status, 'passed');
  assert.equal(uploaded.result.mode, 'dry-run');

  const detail = await call(server, `/api/v1/admin/tasks/${task.id}`, { token: 'admin-token' });
  assert.equal(detail.body.task.result.format, 'json');
  assert.equal(detail.body.task.result.viewer, true);

  const download = await fetch(`${server.url}/api/v1/admin/tasks/${task.id}/report`, {
    headers: { Authorization: 'Bearer admin-token' },
  });
  assert.equal(download.status, 200);
  assert.equal(Buffer.from(await download.arrayBuffer()).toString('utf8'), reportBytes.toString('utf8'));

  const viewer = await fetch(`${server.url}/api/v1/admin/tasks/${task.id}/viewer`, {
    headers: { Authorization: 'Bearer admin-token' },
  });
  assert.equal(viewer.status, 200);
  assert.match(await viewer.text(), /Workflow only/);

  const enrolled = await call(server, '/api/v1/agent/enroll', {
    token: 'enroll-token', method: 'POST', body: { name: 'Other', os: 'macos', arch: 'arm64' },
  });
  const foreign = await fetch(`${server.url}/api/v1/agent/tasks/${task.id}/report`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${enrolled.body.token}`, 'Content-Type': 'application/json' },
    body: reportBytes,
  });
  assert.equal(foreign.status, 403);
});

test('queues, live-edits, pauses, resumes and cancels tasks', async t => {
  const { server } = await serverFor(t);
  await uploadFlow(server, 'agent-token');
  const sse = await Sse.open(server, '/api/v1/agent/stream', 'agent-token');
  t.after(() => sse.close());
  const hello = await sse.next('hello');
  const clientId = hello.data.client.id;
  const created = await call(server, '/api/v1/admin/tasks', {
    token: 'admin-token', method: 'POST',
    body: { name: 'Edit', clientIds: [clientId], steps: [{ id: 'w1', kind: 'wait', durationMs: 1000 }] },
  });
  const task = created.body.tasks[0];
  await sse.next('task.assigned');

  const appended = await call(server, `/api/v1/admin/tasks/${task.id}`, {
    token: 'admin-token', method: 'PATCH',
    body: { revision: 1, appendSteps: [{ id: 'w2', kind: 'wait', durationMs: 2000 }] },
  });
  assert.equal(appended.status, 200);
  assert.equal(appended.body.task.revision, 2);
  assert.equal(appended.body.task.steps.length, 2);
  const updated = await sse.next('task.updated');
  assert.equal(updated.data.task.revision, 2);

  const now = new Date().toISOString();
  await call(server, '/api/v1/agent/events', {
    token: 'agent-token', method: 'POST',
    body: { events: [
      { seq: 1, type: 'task.started', taskId: task.id, revision: 2, at: now },
      { seq: 2, type: 'step.started', taskId: task.id, revision: 2, at: now, stepId: 'w1', index: 0 },
    ] },
  });
  const locked = await call(server, `/api/v1/admin/tasks/${task.id}`, {
    token: 'admin-token', method: 'PATCH',
    body: { revision: 2, steps: [{ id: 'w1', kind: 'wait', durationMs: 50 }] },
  });
  assert.equal(locked.status, 409);
  assert.equal(locked.body.error.code, 'TASK_STEP_LOCKED');

  const paused = await call(server, `/api/v1/admin/tasks/${task.id}/pause`, {
    token: 'admin-token', method: 'POST', body: {},
  });
  assert.equal(paused.body.task.state, 'paused');
  const resumed = await call(server, `/api/v1/admin/tasks/${task.id}/resume`, {
    token: 'admin-token', method: 'POST', body: {},
  });
  assert.equal(resumed.body.task.state, 'running');
  const cancelled = await call(server, `/api/v1/admin/tasks/${task.id}/cancel`, {
    token: 'admin-token', method: 'POST', body: { reason: 'stop' },
  });
  assert.equal(cancelled.body.task.state, 'cancelled');
  assert.equal(cancelled.body.task.error.code, 'TASK_CANCELLED');

  const second = await call(server, '/api/v1/admin/tasks', {
    token: 'admin-token', method: 'POST',
    body: { name: 'Second', clientIds: [clientId], steps: [{ id: 'n1', kind: 'note', text: 'queued' }] },
  });
  assert.equal(second.body.tasks[0].state, 'assigned');
  const assigned = await sse.next('task.assigned');
  assert.equal(assigned.data.task.id, second.body.tasks[0].id);
});

test('enforces admin/agent auth and hides token digests', async t => {
  const { server } = await serverFor(t);
  const adminUi = await fetch(`${server.url}/admin/`);
  assert.equal(adminUi.status, 200);
  assert.match(adminUi.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
  assert.match(await adminUi.text(), /CueKeeper Server/);
  const unauthorized = await call(server, '/api/v1/admin/overview');
  assert.equal(unauthorized.status, 401);
  const wrongScope = await call(server, '/api/v1/admin/overview', { token: 'reader-token' });
  assert.equal(wrongScope.status, 403);
  const agentOnAdmin = await call(server, '/api/v1/admin/overview', { token: 'agent-token' });
  assert.equal(agentOnAdmin.status, 401);

  const clients = await call(server, '/api/v1/admin/clients', { token: 'admin-token' });
  assert.equal(clients.status, 200);
  assert.equal(clients.body.clients.length, 1);
  assert.equal('tokenSha256' in clients.body.clients[0], false);

  const badFlow = await fetch(`${server.url}/api/v1/agent/flows/${flowSha}`, {
    method: 'PUT', headers: { Authorization: 'Bearer agent-token', 'Content-Type': 'application/json' },
    body: Buffer.from('{"id":"wrong"}'),
  });
  assert.equal(badFlow.status, 409);
});

test('mirrors one client workbench through the agent tunnel', async t => {
  const { server } = await serverFor(t);
  const agent = await Sse.open(server, '/api/v1/agent/stream', 'agent-token');
  t.after(() => agent.close());

  const opened = await call(server, '/api/v1/admin/clients/agent-1/remote', {
    token: 'admin-token', method: 'POST', body: {},
  });
  assert.equal(opened.status, 200);
  const first = await fetch(new URL(opened.body.url, server.url), { redirect: 'manual' });
  assert.equal(first.status, 302);
  const cookie = (first.headers.get('set-cookie') ?? '').split(';')[0];
  assert.match(cookie, /^ck_remote=/);

  const pending = fetch(`${server.url}/admin/remote/agent-1/style.css`, { headers: { cookie } });
  const frame = await agent.next('http.request');
  assert.equal(frame.data.request.method, 'GET');
  assert.equal(frame.data.request.path, '/style.css');
  const reply = await call(server, '/api/v1/agent/proxy', {
    token: 'agent-token', method: 'POST',
    body: {
      requestId: frame.data.request.requestId,
      status: 200,
      headers: { 'content-type': 'text/css; charset=utf-8' },
      bodyBase64: Buffer.from('body{}').toString('base64'),
    },
  });
  assert.equal(reply.status, 200);
  const mirrored = await pending;
  assert.equal(mirrored.status, 200);
  assert.equal(mirrored.headers.get('content-type'), 'text/css; charset=utf-8');
  assert.equal(await mirrored.text(), 'body{}');
  assert.match(mirrored.headers.get('content-security-policy') ?? '', /frame-ancestors 'self'/);

  const denied = await fetch(`${server.url}/admin/remote/agent-1/style.css`, { redirect: 'manual' });
  assert.equal(denied.status, 401);
  const otherAgent = await call(server, '/api/v1/agent/proxy', {
    token: 'agent-token', method: 'POST',
    body: { requestId: 'pxy_unknown', status: 200, headers: {}, bodyBase64: '' },
  });
  assert.equal(otherAgent.status, 404);
});

test('sets a client alias and keeps the enrollment name', async t => {
  const { server } = await serverFor(t);
  const agent = await Sse.open(server, '/api/v1/agent/stream', 'agent-token');
  t.after(() => agent.close());
  const patched = await call(server, '/api/v1/admin/clients/agent-1', {
    token: 'admin-token', method: 'PATCH', body: { alias: '  机房 A  ' },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.client.alias, '机房 A');
  assert.equal(patched.body.client.name, 'Agent one');
  await syncAgent(server, 'agent-token', []);
  const detail = await call(server, '/api/v1/admin/clients/agent-1', { token: 'admin-token' });
  assert.equal(detail.body.client.alias, '机房 A');
  const cleared = await call(server, '/api/v1/admin/clients/agent-1', {
    token: 'admin-token', method: 'PATCH', body: { alias: '' },
  });
  assert.equal(cleared.body.client.alias, undefined);
});

test('a workflow download keeps its non-ASCII display name', async t => {
  const { server } = await serverFor(t);
  const bytes = readFileSync(join(root, 'examples', 'cross-app.flow.json'));
  const sha = createHash('sha256').update(bytes).digest('hex');
  await syncAgent(server, 'agent-token', [{
    id: 'cross-app-smoke', name: '跨 App 输入并检查窗口', sha256: sha, bytes: bytes.length,
    updatedAt: new Date().toISOString(),
  }]);
  const upload = await fetch(`${server.url}/api/v1/agent/flows/${sha}`, {
    method: 'PUT', headers: { Authorization: 'Bearer agent-token', 'Content-Type': 'application/json' }, body: bytes,
  });
  assert.equal(upload.status, 200);
  const download = await fetch(`${server.url}/api/v1/admin/flows/${sha}?download=1`, {
    headers: { Authorization: 'Bearer admin-token' },
  });
  assert.equal(download.status, 200);
  const disposition = download.headers.get('content-disposition') ?? '';
  const encoded = /filename\*=UTF-8''([^;]+)/.exec(disposition)?.[1];
  assert.equal(decodeURIComponent(encoded), '跨 App 输入并检查窗口.flow.json');
  const fallback = /filename="([^"]+)"/.exec(disposition)?.[1] ?? '';
  assert.match(fallback, /^[\x20-\x7E]+$/);
  assert.match(fallback, /\.flow\.json$/);
});

test('legacy workbench assets and API calls are rewritten into the mirror prefix', async t => {
  const { server } = await serverFor(t);
  const agent = await Sse.open(server, '/api/v1/agent/stream', 'agent-token');
  t.after(() => agent.close());
  const opened = await call(server, '/api/v1/admin/clients/agent-1/remote', {
    token: 'admin-token', method: 'POST', body: {},
  });
  const first = await fetch(new URL(opened.body.url, server.url), { redirect: 'manual' });
  const cookie = (first.headers.get('set-cookie') ?? '').split(';')[0];

  const page = fetch(`${server.url}/admin/remote/agent-1/`, { headers: { cookie } });
  const pageFrame = await agent.next('http.request');
  assert.equal(pageFrame.data.request.path, '/');
  await call(server, '/api/v1/agent/proxy', {
    token: 'agent-token', method: 'POST',
    body: {
      requestId: pageFrame.data.request.requestId,
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      bodyBase64: Buffer.from(
        '<html><head><script type="module" src="/app.js"></script>' +
        '<link rel="stylesheet" href="/style.css"></head></html>',
      ).toString('base64'),
    },
  });
  const html = await (await page).text();
  assert.match(html, /src="\.\/app\.js"/);
  assert.match(html, /href="\.\/style\.css"/);
  assert.match(html, /var base="\/admin\/remote\/agent-1"/);

  const css = fetch(`${server.url}/admin/remote/agent-1/style.css`, { headers: { cookie } });
  const cssFrame = await agent.next('http.request');
  await call(server, '/api/v1/agent/proxy', {
    token: 'agent-token', method: 'POST',
    body: {
      requestId: cssFrame.data.request.requestId,
      status: 200,
      headers: { 'content-type': 'text/css; charset=utf-8' },
      bodyBase64: Buffer.from("body{background:url('/icon.png')}").toString('base64'),
    },
  });
  assert.equal(await (await css).text(), "body{background:url('./icon.png')}");
});
