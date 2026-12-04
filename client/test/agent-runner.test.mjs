import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { TaskRunner } from '../dist/agent/runner.js';

function task(steps) {
  return {
    id: 'tsk_agent_runner', clientId: 'cli_agent_runner', name: 'runner test',
    state: 'assigned', revision: 1, steps,
    stepStates: steps.map(step => ({ stepId: step.id, kind: step.kind, state: 'pending' })),
    counts: { total: steps.length, passed: 0, failed: 0, blocked: 0, skipped: 0, notCompleted: steps.length },
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
}

function harness(taskRecord, options = {}) {
  const events = [];
  const http = {
    async events(batch) {
      events.push(...batch.map(event => ({ ...event })));
      return { accepted: batch.length, lastSeq: batch.at(-1)?.seq ?? 0 };
    },
  };
  const root = mkdtempSync(join(tmpdir(), 'cuekeeper-agent-runner-'));
  const runner = new TaskRunner(taskRecord, {
    http, workRoot: root, allowShell: true, sleep: (ms, signal) => new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
    }),
    ...options,
  });
  return { runner, events, root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('the shell step reports passed, failed exit and timeout states', async t => {
  const cases = [
    { command: 'printf "hello"', expected: 'passed', code: undefined },
    { command: 'exit 7', expected: 'failed', code: 'SHELL_EXIT' },
    { command: 'sleep 5', timeoutMs: 80, expected: 'failed', code: 'SHELL_TIMEOUT' },
  ];
  for (const [index, spec] of cases.entries()) {
    const steps = [{
      id: `s${index + 1}`, kind: 'shell', command: spec.command,
      ...(spec.timeoutMs === undefined ? {} : { timeoutMs: spec.timeoutMs }),
      captureOutput: true,
    }];
    const { runner, events, cleanup } = harness(task(steps));
    t.after(cleanup);
    const counts = await runner.run();
    const finished = events.find(event => event.type === 'step.finished');
    assert.equal(finished.state, spec.expected, JSON.stringify(events));
    if (spec.code) assert.equal(finished.code, spec.code);
    assert.equal(counts.total, 1);
  }
});

test('the local shell gate blocks before any process is started', async t => {
  const steps = [{ id: 's1', kind: 'shell', command: 'touch should-not-exist' }];
  const { runner, events, root, cleanup } = harness(task(steps), { allowShell: false });
  t.after(cleanup);
  const counts = await runner.run();
  assert.equal(counts.blocked, 1);
  const finished = events.find(event => event.type === 'step.finished');
  assert.equal(finished.state, 'blocked');
  assert.equal(finished.code, 'SHELL_NOT_ALLOWED');
  assert.equal(events.some(event => event.type === 'step.output'), false);
  assert.equal(existsSync(join(root, 'should-not-exist')), false);
});

test('a task creates its missing work root before spawning a shell step', async t => {
  const parent = mkdtempSync(join(tmpdir(), 'cuekeeper-agent-root-'));
  const workRoot = join(parent, 'nested', 'agent-work');
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const steps = [{
    id: 's1', kind: 'shell', captureOutput: true,
    command: `${JSON.stringify(process.execPath)} -e "process.stdout.write(process.cwd())"`,
  }];
  const { runner, events, cleanup } = harness(task(steps), { workRoot });
  t.after(cleanup);
  const counts = await runner.run();
  assert.equal(existsSync(workRoot), true);
  assert.equal(counts.failed, 0);
  const finished = events.find(event => event.type === 'step.finished');
  assert.equal(finished.state, 'passed');
  assert.equal(finished.stdout, realpathSync(workRoot));
});

test('shell output is captured in order and truncated at the protocol limit', async t => {
  const steps = [{
    id: 's1', kind: 'shell', captureOutput: true,
    command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('x'.repeat(20000))"`,
  }];
  const { runner, events, cleanup } = harness(task(steps));
  t.after(cleanup);
  await runner.run();
  const outputs = events.filter(event => event.type === 'step.output');
  assert.ok(outputs.length >= 1);
  assert.ok(outputs.every(event => event.text.length <= 16_384));
  const finished = events.find(event => event.type === 'step.finished');
  assert.equal(finished.stdout.length, 16_384);
  assert.equal(finished.outputTruncated, true);
});

test('a flow step forwards progress and passes inputs to a fake CLI', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cuekeeper-agent-flow-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const flowPath = join(root, 'flow.json');
  writeFileSync(flowPath, JSON.stringify({ version: 2, id: 'agent-flow', name: 'Agent flow', steps: [] }));
  const argsPath = join(root, 'args.json');
  const cli = join(root, 'fake-cli.mjs');
  writeFileSync(cli, `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const inputs = args.includes('--inputs') ? readFileSync(args[args.indexOf('--inputs') + 1], 'utf8') : '';
writeFileSync(${JSON.stringify(argsPath)}, JSON.stringify({ args, inputs }));
console.log(JSON.stringify({ kind: 'step', entry: { id: 'inner-1', kind: 'click', status: 'passed', durationMs: 4 } }));
console.log(JSON.stringify({ ok: true, data: { flowId: 'agent-flow', flowSha256: '${'b'.repeat(64)}', status: 'passed', mode: 'replay', entries: [{ id: 'inner-1', status: 'passed' }] } }));
`, { mode: 0o700 });
  chmodSync(cli, 0o700);
  const steps = [{
    id: 's1', kind: 'flow', flowId: 'agent-flow', flowSha256: 'a'.repeat(64),
    inputs: { account: 'demo' }, headed: true,
  }];
  const { runner, events, cleanup } = harness(task(steps), {
    cliPath: cli, flowFile: async () => flowPath,
  });
  t.after(cleanup);
  const counts = await runner.run();
  const args = JSON.parse(readFileSync(argsPath, 'utf8'));
  assert.equal(args.args[0], 'run');
  assert.match(args.args[1], /flow\.json$/);
  assert.ok(args.args.includes('--json'));
  assert.ok(args.args.includes('--progress'));
  assert.ok(args.args.includes('--headed'));
  assert.ok(args.args.includes('--foreground'));
  assert.ok(args.args.includes('--inputs'));
  assert.deepEqual(JSON.parse(args.inputs), { account: 'demo' });
  assert.equal(counts.passed, 1);
  assert.ok(events.some(event => event.type === 'flow.step' && event.entry.id === 'inner-1'));
  const finished = events.find(event => event.type === 'step.finished');
  assert.equal(finished.state, 'passed');
  assert.deepEqual(finished.flowSteps.map(step => step.id), ['inner-1']);
  const report = runner.report();
  assert.equal(report.flowSha256, 'b'.repeat(64));
  assert.equal(JSON.parse(report.body).flowId, 'agent-flow');
  const log = runner.logText();
  assert.match(log, /===== step 01 · flow s1 =====/);
  assert.match(log, /\[01\] click inner-1 · passed/);
});

test('a workflow containing a shell step is passed to the CLI as one flow', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cuekeeper-agent-flow-shell-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const flowPath = join(root, 'flow.json');
  const flow = {
    version: 1, id: 'shell-flow', name: 'Shell flow',
    target: { app: 'com.example.Shell', window: 'Fixture' },
    steps: [{ id: 'shell-1', kind: 'shell', argv: ['/bin/echo', 'ok'] }],
  };
  writeFileSync(flowPath, JSON.stringify(flow));
  const argsPath = join(root, 'args.json');
  const cli = join(root, 'fake-cli.mjs');
  writeFileSync(cli, `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
writeFileSync(${JSON.stringify(argsPath)}, JSON.stringify({
  args, flow: JSON.parse(readFileSync(args[1], 'utf8')),
}));
const reportPath = args[args.indexOf('--report') + 1];
writeFileSync(reportPath, JSON.stringify({
  flowId: 'shell-flow', flowSha256: '${'d'.repeat(64)}', status: 'passed', mode: 'replay',
  entries: [{
    id: 'shell-1', kind: 'shell', status: 'passed',
    shell: { stdout: { text: 'v2-shell-ok' }, stderr: { text: 'v2-shell-err' } },
  }],
}));
console.log(JSON.stringify({ kind: 'step', entry: {
  id: 'shell-1', kind: 'shell', status: 'passed',
  shell: { stdout: { text: 'v2-shell-ok' }, stderr: { text: 'v2-shell-err' } },
} }));
`, { mode: 0o700 });
  chmodSync(cli, 0o700);
  const steps = [{ id: 's1', kind: 'flow', flowId: 'shell-flow', flowSha256: 'a'.repeat(64) }];
  const { runner, events, cleanup } = harness(task(steps), {
    cliPath: cli, flowFile: async () => flowPath,
  });
  t.after(cleanup);
  const counts = await runner.run();
  const observed = JSON.parse(readFileSync(argsPath, 'utf8'));
  assert.equal(observed.flow.steps[0].kind, 'shell');
  assert.deepEqual(observed.flow.steps[0].argv, ['/bin/echo', 'ok']);
  assert.ok(observed.args.includes('--report'));
  assert.ok(observed.args.includes('--allow-shell'));
  assert.ok(observed.args.includes('--capture-shell-output'));
  assert.equal(observed.args.includes('--foreground'), false);
  assert.equal(steps.length, 1);
  assert.equal(counts.passed, 1);
  assert.ok(events.some(event => event.type === 'flow.step' && event.entry.id === 'shell-1'));
  assert.equal(runner.report().flowSha256, 'd'.repeat(64));
  const log = runner.logText() ?? '';
  assert.match(log, /v2-shell-ok/);
  assert.match(log, /v2-shell-err/);
});

test('a failed flow keeps the report the CLI emitted with ok:false', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cuekeeper-agent-flow-fail-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const flowPath = join(root, 'flow.json');
  writeFileSync(flowPath, JSON.stringify({ version: 2, id: 'agent-flow', name: 'Agent flow', steps: [] }));
  const cli = join(root, 'fake-cli.mjs');
  writeFileSync(cli, `#!/usr/bin/env node
console.log(JSON.stringify({ ok: false, data: {
  flowId: 'agent-flow', flowSha256: '${'c'.repeat(64)}', status: 'failed', mode: 'replay',
  entries: [{ id: 'inner-1', status: 'failed', code: 'CLICK_FAILED', message: 'window gone' }],
} }));
process.exitCode = 1;
`, { mode: 0o700 });
  chmodSync(cli, 0o700);
  const steps = [{ id: 's1', kind: 'flow', flowId: 'agent-flow', flowSha256: 'a'.repeat(64) }];
  const { runner, events, cleanup } = harness(task(steps), {
    cliPath: cli, flowFile: async () => flowPath,
  });
  t.after(cleanup);
  const counts = await runner.run();
  assert.equal(counts.failed, 1);
  const finished = events.find(event => event.type === 'step.finished');
  assert.equal(finished.code, 'CLICK_FAILED');
  assert.equal(runner.report().flowSha256, 'c'.repeat(64));
});

test('a CLI error envelope reaches the step result instead of a bare FLOW_EXIT', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cuekeeper-agent-flow-error-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const flowPath = join(root, 'flow.json');
  writeFileSync(flowPath, JSON.stringify({ version: 2, id: 'gap-flow', name: 'Gap flow', steps: [] }));
  const cli = join(root, 'fake-cli.mjs');
  writeFileSync(cli, `#!/usr/bin/env node
process.stderr.write('Flow global-a35e5b1f has unresolved capture gaps at s7: CAPTURE_SCOPE_UNVERIFIED\\n');
console.log(JSON.stringify({ ok: false, error: {
  code: 'CAPTURE_GAP',
  message: 'Flow global-a35e5b1f has unresolved capture gaps at s7: CAPTURE_SCOPE_UNVERIFIED',
} }));
process.exitCode = 1;
`, { mode: 0o700 });
  chmodSync(cli, 0o700);
  const steps = [{ id: 's1', kind: 'flow', flowId: 'gap-flow', flowSha256: 'a'.repeat(64) }];
  const { runner, events, cleanup } = harness(task(steps), {
    cliPath: cli, flowFile: async () => flowPath,
  });
  t.after(cleanup);
  const counts = await runner.run();
  assert.equal(counts.failed, 1);
  const finished = events.find(event => event.type === 'step.finished');
  assert.equal(finished.code, 'CAPTURE_GAP');
  assert.match(finished.message, /unresolved capture gaps at s7/);
  assert.match(finished.stderr, /unresolved capture gaps at s7/);
});

test('the real CLI gap refusal is reported with its step ids', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cuekeeper-agent-flow-real-gap-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const flowPath = join(root, 'flow.json');
  writeFileSync(flowPath, JSON.stringify({
    version: 2, id: 'real-gap', name: 'Real gap',
    steps: [{ id: 's7', kind: 'gap', code: 'CAPTURE_SCOPE_UNVERIFIED' }],
  }));
  const steps = [{ id: 's1', kind: 'flow', flowId: 'real-gap', flowSha256: 'a'.repeat(64) }];
  const { runner, events, cleanup } = harness(task(steps), { flowFile: async () => flowPath });
  t.after(cleanup);
  const counts = await runner.run();
  assert.equal(counts.failed, 1);
  const finished = events.find(event => event.type === 'step.finished');
  assert.equal(finished.code, 'CAPTURE_GAP');
  assert.match(finished.message, /s7: CAPTURE_SCOPE_UNVERIFIED/);
});

test('event sequences start at the server lastSeq plus one', async t => {
  const record = task([{ id: 's1', kind: 'note', text: 'hello' }]);
  record.lastAgentSeq = 41;
  const { runner, events, cleanup } = harness(record);
  t.after(cleanup);
  await runner.run();
  assert.equal(events[0].seq, 42);
  assert.deepEqual(events.map(event => event.seq), events.map((_, index) => 42 + index));
  assert.equal(events.at(-1).type, 'task.finished');
});

test('event batches retry with the same monotonic sequence', async () => {
  const { TaskEventLog } = await import('../dist/agent/events.js');
  const received = [];
  let attempts = 0;
  const http = {
    async events(batch) {
      attempts += 1;
      if (attempts === 1) throw new Error('temporary network failure');
      received.push(...batch);
      return { accepted: batch.length, lastSeq: batch.at(-1).seq };
    },
  };
  const log = new TaskEventLog(http, 'tsk_retry', 2, 1, async () => undefined);
  log.emit('task.started');
  log.emit('task.progress', { message: 'working' });
  await log.flush();
  assert.equal(attempts, 2);
  assert.deepEqual(received.map(event => event.seq), [1, 2]);
  assert.ok(received.every(event => event.revision === 2));
});

test('pause waits after the current step and resume continues the task', async t => {
  const steps = [{ id: 's1', kind: 'wait', durationMs: 10 }];
  const { runner, cleanup } = harness(task(steps));
  t.after(cleanup);
  runner.pause();
  const running = runner.run();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(runner.state, 'assigned');
  runner.resume();
  const counts = await running;
  assert.equal(counts.passed, 1);
});

test('cancel stops the running shell and finishes the task as cancelled', async t => {
  const steps = [{ id: 's1', kind: 'shell', command: 'sleep 5' }];
  const { runner, events, cleanup } = harness(task(steps));
  t.after(cleanup);
  const running = runner.run();
  const deadline = Date.now() + 2_000;
  while (!events.some(event => event.type === 'step.started') && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  runner.cancel('operator cancelled');
  await running;
  const finished = events.find(event => event.type === 'task.finished');
  assert.equal(finished.state, 'cancelled');
  assert.equal(finished.code, 'TASK_CANCELLED');
  assert.ok(events.some(event => event.type === 'step.finished' && event.state === 'cancelled'));
});

test('the task log has a section for every step, not just shell', async t => {
  const steps = [
    { id: 's1', kind: 'shell', command: 'printf out' },
    { id: 's2', kind: 'wait', durationMs: 1 },
    { id: 's3', kind: 'note', text: 'after shell' },
  ];
  const { runner, cleanup } = harness(task(steps));
  t.after(cleanup);
  await runner.run();
  const log = runner.logText();
  assert.match(log, /===== step 01 · shell s1 =====/);
  assert.match(log, /===== step 02 · wait s2 =====/);
  assert.match(log, /===== step 03 · note s3 =====/);
  assert.match(log, /\[finished\] passed/);
  assert.match(log, /stdout:\nout/);
});

test('keeps shell output in the task log even without captureOutput', async t => {
  const steps = [{ id: 's1', kind: 'shell', command: 'printf out; printf err >&2' }];
  const { runner, cleanup } = harness(task(steps));
  t.after(cleanup);
  await runner.run();
  const log = runner.logText();
  assert.match(log, /shell s1/);
  assert.match(log, /stdout:\nout/);
  assert.match(log, /stderr:\nerr/);
});
