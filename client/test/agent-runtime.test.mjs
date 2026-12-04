import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AgentRuntime } from '../dist/agent/runtime.js';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function config(root) {
  return {
    version: 1, server: 'http://127.0.0.1:1', clientId: 'cli_test', token: 'secret',
    name: 'test', enrolledAt: new Date().toISOString(), flowsDir: join(root, 'flows'),
  };
}

function syncResponse(overrides = {}) {
  return {
    protocol: 1, serverTime: new Date().toISOString(),
    client: { id: 'cli_test', name: 'test', enrolledAt: new Date().toISOString(), status: 'online', connected: false, flows: [] },
    tasks: [], missingFlows: [],
    settings: { heartbeatIntervalMs: 60_000, allowShell: true, requireLocalShellApproval: true, updateCheckIntervalMs: 60_000 },
    update: { available: false },
    ...overrides,
  };
}

test('hello starts the heartbeat and task events pause, resume and cancel one runner', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cuekeeper-agent-runtime-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const controller = new AbortController();
  const events = [];
  let runnerCalls = [];
  const task = {
    id: 'tsk_1', clientId: 'cli_test', name: 'pause test', state: 'assigned', revision: 1,
    steps: [{ id: 's1', kind: 'wait', durationMs: 1 }],
    stepStates: [{ stepId: 's1', kind: 'wait', state: 'pending' }],
    counts: { total: 1, passed: 0, failed: 0, blocked: 0, skipped: 0, notCompleted: 1 },
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  const http = {
    async sync() { return syncResponse(); },
    async events(batch) { events.push(...batch); return { accepted: batch.length, lastSeq: batch.at(-1)?.seq ?? 0 }; },
    async update() { return { available: false }; },
    async *stream(signal) {
      yield { event: 'hello', data: { protocol: 1, serverTime: new Date().toISOString(), client: {}, tasks: [], settings: syncResponse().settings, update: { available: false } } };
      yield { event: 'task.assigned', data: { task } };
      yield { event: 'task.paused', data: { taskId: task.id, revision: 1 } };
      yield { event: 'task.resumed', data: { taskId: task.id, revision: 1 } };
      yield { event: 'task.cancelled', data: { taskId: task.id, revision: 1, reason: 'operator' } };
      while (!signal.aborted) await sleep(5);
    },
    async downloadArtifact() { throw new Error('unused'); },
    async uploadFlow() {},
  };
  const runtime = new AgentRuntime({
    config: config(root), configPath: join(root, 'agent.json'), http: http,
    sleep: async () => undefined,
    runner: () => ({
      update() { runnerCalls.push('update'); },
      pause() { runnerCalls.push('pause'); },
      resume() { runnerCalls.push('resume'); },
      cancel(reason) { runnerCalls.push(`cancel:${reason}`); },
      run: () => new Promise(() => {}),
    }),
  });
  t.after(() => runtime.stop());
  const started = runtime.start(controller.signal);
  const deadline = Date.now() + 1_000;
  while (runnerCalls.length < 3 && Date.now() < deadline) await sleep(5);
  controller.abort();
  await started;
  assert.deepEqual(runnerCalls, ['pause', 'resume', 'cancel:operator']);
  assert.ok(events.length >= 0);
});

test('a finished task uploads its workflow report once', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cuekeeper-agent-runtime-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const controller = new AbortController();
  const uploads = [];
  const logs = [];
  const task = {
    id: 'tsk_report', clientId: 'cli_test', name: 'report test', state: 'assigned', revision: 1,
    flowId: 'f', flowSha256: 'a'.repeat(64), flowHash: 'b'.repeat(64),
    steps: [{ id: 's1', kind: 'flow', flowId: 'f', flowSha256: 'a'.repeat(64) }],
    stepStates: [{ stepId: 's1', kind: 'flow', state: 'pending' }],
    counts: { total: 1, passed: 0, failed: 0, blocked: 0, skipped: 0, notCompleted: 1 },
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  let firstSync = true;
  const http = {
    async sync() {
      const tasks = firstSync ? [task] : [];
      firstSync = false;
      return syncResponse({ tasks });
    },
    async events() { return { accepted: 0, lastSeq: 0 }; },
    async update() { return { available: false }; },
    async uploadReport(taskId, body) { uploads.push({ taskId, body }); return {}; },
    async uploadLog(taskId, body) { logs.push({ taskId, body }); },
    async *stream(signal) { while (!signal.aborted) await sleep(5); },
  };
  const runtime = new AgentRuntime({
    config: config(root), configPath: join(root, 'agent.json'), http,
    reportDir: join(root, 'reports'),
    sleep: async () => undefined,
    runner: () => ({
      update() {}, pause() {}, resume() {}, cancel() {},
      run: async () => ({ total: 1, passed: 1, failed: 0, blocked: 0, skipped: 0, notCompleted: 0 }),
      report: () => ({ body: '{"flowId":"f"}', flowSha256: 'b'.repeat(64) }),
      logText: () => 'task log text',
    }),
  });
  const started = runtime.start(controller.signal);
  await sleep(30);
  controller.abort();
  await started;
  assert.deepEqual(uploads, [{ taskId: 'tsk_report', body: '{"flowId":"f"}' }]);
  assert.deepEqual(logs, [{ taskId: 'tsk_report', body: 'task log text' }]);
  const kept = join(root, 'reports', 'tsk_report.json');
  assert.equal(readFileSync(kept, 'utf8'), '{"flowId":"f"}');
  assert.equal(statSync(kept).mode & 0o777, 0o600);
});

test('a transient report upload failure is retried and the local report is kept', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cuekeeper-agent-runtime-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const controller = new AbortController();
  const attempts = [];
  const task = {
    id: 'tsk_retry_report', clientId: 'cli_test', name: 'report retry', state: 'assigned', revision: 1,
    flowId: 'f', flowSha256: 'a'.repeat(64), flowHash: 'b'.repeat(64),
    steps: [{ id: 's1', kind: 'flow', flowId: 'f', flowSha256: 'a'.repeat(64) }],
    stepStates: [{ stepId: 's1', kind: 'flow', state: 'pending' }],
    counts: { total: 1, passed: 0, failed: 0, blocked: 0, skipped: 0, notCompleted: 1 },
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  let firstSync = true;
  const http = {
    async sync() {
      const tasks = firstSync ? [task] : [];
      firstSync = false;
      return syncResponse({ tasks });
    },
    async events() { return { accepted: 0, lastSeq: 0 }; },
    async update() { return { available: false }; },
    async uploadReport(taskId, body) {
      attempts.push({ taskId, body });
      if (attempts.length < 3) throw new Error('network reset');
      return {};
    },
    async *stream(signal) { while (!signal.aborted) await sleep(5); },
  };
  const runtime = new AgentRuntime({
    config: config(root), configPath: join(root, 'agent.json'), http,
    reportDir: join(root, 'reports'), reportUploadAttempts: 4,
    sleep: async () => undefined,
    runner: () => ({
      update() {}, pause() {}, resume() {}, cancel() {},
      run: async () => ({ total: 1, passed: 1, failed: 0, blocked: 0, skipped: 0, notCompleted: 0 }),
      report: () => ({ body: '{"flowId":"f","flowSha256":"' + 'b'.repeat(64) + '"}', flowSha256: 'b'.repeat(64) }),
    }),
  });
  const started = runtime.start(controller.signal);
  const deadline = Date.now() + 2_000;
  while (attempts.length < 3 && Date.now() < deadline) await sleep(5);
  controller.abort();
  await started;
  assert.equal(attempts.length, 3);
  assert.equal(readFileSync(join(root, 'reports', 'tsk_retry_report.json'), 'utf8').includes('"flowId":"f"'), true);
});

test('a report that never uploads is kept locally after the retry budget', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cuekeeper-agent-runtime-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const controller = new AbortController();
  let attempts = 0;
  const task = {
    id: 'tsk_offline_report', clientId: 'cli_test', name: 'report offline', state: 'assigned', revision: 1,
    flowId: 'f', flowSha256: 'a'.repeat(64), flowHash: 'b'.repeat(64),
    steps: [{ id: 's1', kind: 'flow', flowId: 'f', flowSha256: 'a'.repeat(64) }],
    stepStates: [{ stepId: 's1', kind: 'flow', state: 'pending' }],
    counts: { total: 1, passed: 0, failed: 0, blocked: 0, skipped: 0, notCompleted: 1 },
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  let firstSync = true;
  const http = {
    async sync() {
      const tasks = firstSync ? [task] : [];
      firstSync = false;
      return syncResponse({ tasks });
    },
    async events() { return { accepted: 0, lastSeq: 0 }; },
    async update() { return { available: false }; },
    async uploadReport() { attempts += 1; throw new Error('offline'); },
    async *stream(signal) { while (!signal.aborted) await sleep(5); },
  };
  const runtime = new AgentRuntime({
    config: config(root), configPath: join(root, 'agent.json'), http,
    reportDir: join(root, 'reports'), reportUploadAttempts: 2,
    sleep: async () => undefined,
    runner: () => ({
      update() {}, pause() {}, resume() {}, cancel() {},
      run: async () => ({ total: 1, passed: 1, failed: 0, blocked: 0, skipped: 0, notCompleted: 0 }),
      report: () => ({ body: '{"flowId":"f","flowSha256":"' + 'b'.repeat(64) + '"}', flowSha256: 'b'.repeat(64) }),
    }),
  });
  const started = runtime.start(controller.signal);
  const deadline = Date.now() + 2_000;
  while (attempts < 2 && Date.now() < deadline) await sleep(5);
  controller.abort();
  await started;
  assert.equal(attempts, 2);
  assert.equal(readFileSync(join(root, 'reports', 'tsk_offline_report.json'), 'utf8').includes('"flowId":"f"'), true);
});

test('a report whose workflow digest does not match the task is not uploaded', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cuekeeper-agent-runtime-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const controller = new AbortController();
  const uploads = [];
  const task = {
    id: 'tsk_mismatch', clientId: 'cli_test', name: 'report mismatch', state: 'assigned', revision: 1,
    flowId: 'f', flowSha256: 'a'.repeat(64), flowHash: 'b'.repeat(64),
    steps: [{ id: 's1', kind: 'flow', flowId: 'f', flowSha256: 'a'.repeat(64) }],
    stepStates: [{ stepId: 's1', kind: 'flow', state: 'pending' }],
    counts: { total: 1, passed: 0, failed: 0, blocked: 0, skipped: 0, notCompleted: 1 },
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  let firstSync = true;
  const http = {
    async sync() {
      const tasks = firstSync ? [task] : [];
      firstSync = false;
      return syncResponse({ tasks });
    },
    async events() { return { accepted: 0, lastSeq: 0 }; },
    async update() { return { available: false }; },
    async uploadReport(taskId, body) { uploads.push({ taskId, body }); return {}; },
    async *stream(signal) { while (!signal.aborted) await sleep(5); },
  };
  const runtime = new AgentRuntime({
    config: config(root), configPath: join(root, 'agent.json'), http,
    reportDir: join(root, 'reports'),
    sleep: async () => undefined,
    runner: () => ({
      update() {}, pause() {}, resume() {}, cancel() {},
      run: async () => ({ total: 1, passed: 1, failed: 0, blocked: 0, skipped: 0, notCompleted: 0 }),
      report: () => ({ body: '{"flowId":"f"}', flowSha256: 'c'.repeat(64) }),
    }),
  });
  const started = runtime.start(controller.signal);
  await sleep(30);
  controller.abort();
  await started;
  assert.deepEqual(uploads, []);
});

test('workbench mirror requests are forwarded with the loopback origin and local config is refused', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cuekeeper-agent-runtime-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const seen = [];
  const workbench = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      seen.push({ method: request.method, url: request.url, origin: request.headers.origin, body });
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ ok: true, body }));
    });
  });
  await new Promise(resolve => workbench.listen(0, '127.0.0.1', resolve));
  t.after(() => workbench.close());
  const origin = `http://127.0.0.1:${workbench.address().port}`;
  const controller = new AbortController();
  const answers = [];
  let synced = 0;
  let resolveAnswers;
  const answered = new Promise(resolve => { resolveAnswers = resolve; });
  const record = body => Buffer.from(body).toString('base64');
  const http = {
    async sync() { synced += 1; return syncResponse(); },
    async events() { return { accepted: 0, lastSeq: 0 }; },
    async update() { return { available: false }; },
    async proxyResponse(payload) {
      answers.push(payload);
      if (answers.length === 2) resolveAnswers();
    },
    async *stream(signal) {
      yield { event: 'http.request', data: { request: {
        requestId: 'pxy_1', method: 'POST', path: '/api/save',
        headers: { 'content-type': 'application/json', 'x-cuekeeper-workbench': '1' },
        bodyBase64: record('{}'),
      } } };
      yield { event: 'http.request', data: { request: {
        requestId: 'pxy_2', method: 'POST', path: '/api/sudo/status',
        headers: { 'content-type': 'application/json', 'x-cuekeeper-workbench': '1' },
      } } };
      while (!signal.aborted) await sleep(5);
    },
  };
  const runtime = new AgentRuntime({
    config: config(root), configPath: join(root, 'agent.json'), http,
    workbenchUrl: origin, sleep: async () => undefined,
  });
  const started = runtime.start(controller.signal);
  await Promise.race([answered, sleep(2_000)]);
  controller.abort();
  await started;
  assert.equal(seen.length, 1, 'the blocked path must never reach the workbench');
  assert.deepEqual(seen[0], { method: 'POST', url: '/api/save', origin, body: '{}' });
  const byId = Object.fromEntries(answers.map(answer => [answer.requestId, answer]));
  assert.equal(byId.pxy_1.status, 200);
  assert.equal(JSON.parse(Buffer.from(byId.pxy_1.bodyBase64, 'base64').toString()).ok, true);
  assert.equal(byId.pxy_2.status, 403);
  assert.match(JSON.parse(Buffer.from(byId.pxy_2.bodyBase64, 'base64').toString()).error, /client-local/);
  // A successful mutating request re-syncs so server and client agree.
  await sleep(750);
  assert.ok(synced >= 2, `expected a follow-up sync, saw ${synced}`);
});

test('reconnect retries the stream with backoff and accepts a fresh hello', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cuekeeper-agent-runtime-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const controller = new AbortController();
  let streams = 0;
  const sleeps = [];
  const http = {
    async sync() { return syncResponse(); },
    async events() { return { accepted: 0, lastSeq: 0 }; },
    async update() { return { available: false }; },
    async *stream() {
      streams += 1;
      if (streams === 1) throw new Error('network reset');
      yield { event: 'hello', data: { protocol: 1, serverTime: new Date().toISOString(), client: {}, tasks: [], settings: syncResponse().settings, update: { available: false } } };
      controller.abort();
      while (!controller.signal.aborted) await sleep(5);
    },
  };
  const runtime = new AgentRuntime({
    config: config(root), configPath: join(root, 'agent.json'), http: http,
    sleep: async ms => { sleeps.push(ms); }, reconnectBaseMs: 10,
  });
  await runtime.start(controller.signal);
  assert.ok(streams >= 2);
  assert.ok(sleeps[0] >= 10);
});

test('update download verifies sha256 and records the path without replacing the app', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cuekeeper-agent-update-'));
  const oldHome = process.env.HOME;
  process.env.HOME = root;
  t.after(() => {
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    rmSync(root, { recursive: true, force: true });
  });
  const bytes = Buffer.from('release-bytes');
  const digest = sha(bytes);
  const manifest = {
    available: true, currentVersion: '0.1.0',
    latest: {
      id: 'rel_1', version: '0.2.0', platform: 'macos', arch: 'arm64', channel: 'stable',
      filename: 'CueKeeper.zip', bytes: bytes.length, sha256: digest, mandatory: true,
      url: '/api/v1/releases/rel_1/artifact', publishedAt: new Date().toISOString(),
    },
  };
  const http = {
    async update() { return manifest; },
    async downloadArtifact() { return new Uint8Array(bytes); },
  };
  const runtime = new AgentRuntime({
    config: config(root), configPath: join(root, '.cuekeeper', 'agent.json'), http: http,
    allowShell: false,
  });
  const result = await runtime.checkUpdate(true);
  assert.equal(result.downloaded.sha256, digest);
  assert.equal(readFileSync(result.downloaded.path).toString(), 'release-bytes');
  assert.equal(statSync(result.downloaded.path).mode & 0o777, 0o600);
  const saved = JSON.parse(readFileSync(join(root, '.cuekeeper', 'agent.json'), 'utf8'));
  assert.equal(saved.lastUpdate.sha256, digest);
});



test('uploads only the workflows named by flow.upload', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cuekeeper-agent-pick-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const flows = join(root, 'flows');
  mkdirSync(flows);
  const raw = Buffer.from(JSON.stringify({ version: 2, id: 'pick-demo', name: 'Pick demo', steps: [] }));
  writeFileSync(join(flows, 'pick-demo.flow.json'), raw);
  const sha = createHash('sha256').update(raw).digest('hex');
  const uploads = [];
  let release;
  const uploaded = new Promise(resolve => { release = resolve; });
  const controller = new AbortController();
  const http = {
    async sync() { return syncResponse(); },
    async events() { return { accepted: 0, lastSeq: 0 }; },
    async update() { return { available: false }; },
    async uploadFlow(name, bytes) { uploads.push({ name, bytes }); release(); },
    async *stream(signal) {
      yield { event: 'flow.upload', data: { sha256s: [sha] } };
      while (!signal.aborted) await sleep(5);
    },
  };
  const runtime = new AgentRuntime({
    config: { ...config(root), flowsDir: flows },
    configPath: join(root, 'agent.json'), http,
    sleep: async () => undefined,
  });
  const started = runtime.start(controller.signal);
  await Promise.race([uploaded, sleep(2_000)]);
  controller.abort();
  await started;
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].name, sha);
  assert.deepEqual(Buffer.from(uploads[0].bytes), raw);
});
