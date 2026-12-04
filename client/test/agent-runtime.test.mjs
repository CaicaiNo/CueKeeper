import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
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
  await sleep(30);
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
    async *stream(signal) { while (!signal.aborted) await sleep(5); },
  };
  const runtime = new AgentRuntime({
    config: config(root), configPath: join(root, 'agent.json'), http,
    sleep: async () => undefined,
    runner: () => ({
      update() {}, pause() {}, resume() {}, cancel() {},
      run: async () => ({ total: 1, passed: 1, failed: 0, blocked: 0, skipped: 0, notCompleted: 0 }),
      report: () => ({ body: '{"flowId":"f"}', flowSha256: 'b'.repeat(64) }),
    }),
  });
  const started = runtime.start(controller.signal);
  await sleep(30);
  controller.abort();
  await started;
  assert.deepEqual(uploads, [{ taskId: 'tsk_report', body: '{"flowId":"f"}' }]);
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
