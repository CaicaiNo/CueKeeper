import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startWorkbench } from '../dist/workbench.js';
import { workbenchBatchCheck } from '../dist/contracts-workbench.js';

const example = async name => JSON.parse(await readFile(new URL(`../../examples/${name}.json`, import.meta.url), 'utf8'));
const writeJson = (path, value) => writeFile(path, JSON.stringify(value));

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'cuekeeper-batch-view-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'run');
  await mkdir(directory);
  const template = await example('textedit.flow');
  await writeJson(join(directory, 'flow.json'), template);
  const first = { ...structuredClone(template), id: 'login-order', name: '登录并下单' };
  const second = { ...structuredClone(template), id: 'refund', name: '退款流程' };
  await writeJson(join(directory, 'test-1111.test.json'), first);
  await writeJson(join(directory, 'test-2222.test.json'), second);
  return { root, directory, first, second, template };
}

/** A replay CLI that writes a report, fails the 退款 flow and records its argv. */
async function stubCli(t, root) {
  const stub = join(root, 'stub-batch-cli.mjs');
  const log = join(root, 'runs.log');
  const argvLog = join(root, 'argv.log');
  await writeFile(stub, [
    "import { appendFile, readFile, writeFile } from 'node:fs/promises';",
    'const args = process.argv.slice(2);',
    'if (process.env.CUEKEEPER_BATCH_ARGV_LOG) {',
    '  await appendFile(process.env.CUEKEEPER_BATCH_ARGV_LOG, JSON.stringify(args) + "\\n");',
    '}',
    'const delay = Number(process.env.CUEKEEPER_BATCH_DELAY ?? 0);',
    'if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));',
    'const path = args[1];',
    'const document = JSON.parse(await readFile(path, "utf8"));',
    'const flow = document.flow ?? document;',
    'const reportPath = args[args.indexOf("--report") + 1];',
    'const fail = flow.name.includes("退款");',
    'const entries = flow.steps.map((step, index) => ({',
    '  id: step.id, kind: step.kind, atMs: index * 10, durationMs: 5,',
    '  status: fail && index === 1 ? "failed" : index > 1 && fail ? "skipped" : "passed",',
    '  ...(fail && index === 1 ? { code: "ASSERTION_FALSE", message: "期望「退款成功」可见",',
    '    assertion: { expected: { property: "text", equals: "退款成功" }, actual: "待退款" } } : {}),',
    '}));',
    'const report = { version: 1, flowId: flow.id, flowSha256: "a".repeat(64),',
    '  startedAt: new Date().toISOString(), mode: "replay", status: fail ? "failed" : "passed", entries };',
    'await writeFile(reportPath, JSON.stringify(report));',
    'await appendFile(process.env.CUEKEEPER_BATCH_LOG, `${flow.name}\\n`);',
    'process.stdout.write(JSON.stringify({ ok: !fail, data: report }) + "\\n", () => process.exit(fail ? 1 : 0));',
    '',
  ].join('\n'));
  process.env.CUEKEEPER_BATCH_LOG = log;
  process.env.CUEKEEPER_BATCH_ARGV_LOG = argvLog;
  t.after(() => {
    delete process.env.CUEKEEPER_BATCH_LOG;
    delete process.env.CUEKEEPER_BATCH_ARGV_LOG;
  });
  return { stub, log, argvLog };
}

async function server(t, { root, stub, directory }, extra = {}) {
  const cancellation = new AbortController();
  const started = await startWorkbench({
    port: 0, allowLive: true, library: join(root, 'library'),
    signal: cancellation.signal, cliPath: stub, directory, ...extra,
  });
  t.after(async () => { cancellation.abort(); await started.closed; });
  async function post(route, payload) {
    const response = await fetch(`${started.url}/api/${route}`, {
      method: 'POST',
      headers: { origin: started.url, 'content-type': 'application/json', 'x-cuekeeper-workbench': '1' },
      body: JSON.stringify(payload),
    });
    return { status: response.status, body: await response.json() };
  }
  return { post, url: started.url };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(post, predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = (await post('batch/state', {})).body;
    if (predicate(state)) return state;
    await sleep(20);
  }
  throw new Error('The batch did not reach the expected state');
}

test('the queue renames, copies and deletes workflows', async t => {
  const { root, directory } = await fixture(t);
  const { stub } = await stubCli(t, root);
  const { post } = await server(t, { root, stub, directory });

  const listed = (await post('batch/state', {})).body;
  const login = listed.items.find(item => item.flowName === '登录并下单');
  assert.ok(login);

  const renamed = await post('batch/alias', { path: login.path, alias: '夜间登录' });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.item.name, '夜间登录');
  assert.equal(renamed.body.snapshot.items.find(item => item.path === login.path).name, '夜间登录');
  assert.deepEqual(JSON.parse(await readFile(join(directory, '.cuekeeper-batch-aliases.json'), 'utf8')), {
    version: 1, aliases: { [login.file]: '夜间登录' },
  });

  const copied = await post('batch/copy', { path: login.path });
  assert.equal(copied.status, 201);
  assert.notEqual(copied.body.item.path, login.path);
  assert.equal(copied.body.item.name, '夜间登录 副本');
  assert.match(copied.body.item.file, /^test-.+\.test\.json$/);
  const copiedDocument = JSON.parse(await readFile(copied.body.item.path, 'utf8'));
  assert.notEqual(copiedDocument.id, 'login-order');
  assert.equal(copiedDocument.name, '夜间登录 副本');
  assert.equal(copied.body.snapshot.items.length, 3);

  const deleted = await post('batch/delete', { path: copied.body.item.path });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.snapshot.items.length, 2);
  await assert.rejects(readFile(copied.body.item.path, 'utf8'), { code: 'ENOENT' });

  const cleared = await post('batch/alias', { path: login.path, alias: '' });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.item.name, '登录并下单');
  assert.equal(cleared.body.item.alias, undefined);
});

test('the queue opens a workflow folder only for a listed item', async t => {
  const { root, directory } = await fixture(t);
  const { stub } = await stubCli(t, root);
  const opened = [];
  const { post } = await server(t, { root, stub, directory }, {
    openWorkflowFolder: path => opened.push(path),
  });
  const listed = (await post('batch/state', {})).body;
  const item = listed.items[0];

  const result = await post('batch/reveal', { path: item.path });
  assert.equal(result.status, 200);
  assert.deepEqual(opened, [item.path], 'the server opens the validated folder');

  const outside = await post('batch/reveal', { path: join(directory, 'missing.flow.json') });
  assert.equal(outside.status, 400);
  assert.match(outside.body.error, /not in this queue/);
  assert.deepEqual(opened, [item.path], 'an unknown path never reaches the Finder call');
});

test('a multi-selection deletes every selected workflow atomically', async t => {
  const { root, directory } = await fixture(t);
  const { stub } = await stubCli(t, root);
  const { post } = await server(t, { root, stub, directory });
  const listed = (await post('batch/state', {})).body;
  assert.equal(listed.items.length, 2);

  const rejected = await post('batch/delete', {
    paths: [...listed.items.map(item => item.path), join(directory, 'test-missing.test.json')],
  });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.error, 'UNKNOWN_ITEM');
  assert.equal((await post('batch/state', {})).body.items.length, 2, 'a mixed selection deletes nothing');

  const deleted = await post('batch/delete', { paths: listed.items.map(item => item.path) });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.deleted.length, 2);
  assert.equal(deleted.body.snapshot.items.length, 0);
  for (const item of listed.items) {
    await assert.rejects(readFile(item.path, 'utf8'), { code: 'ENOENT' });
  }
});

test('a batch lists saved items, runs them serially for every round and reports each row', async t => {
  const { root, directory } = await fixture(t);
  const { stub, log } = await stubCli(t, root);
  const { post } = await server(t, { root, stub, directory });

  const listed = await post('batch/state', {});
  assert.equal(listed.status, 200);
  assert.equal(listed.body.items.length, 2);
  assert.deepEqual(listed.body.items.map(item => item.name).sort(), ['登录并下单', '退款流程']);
  assert.ok(listed.body.items.every(item => item.selected));

  const started = await post('batch/start', {
    items: listed.body.items.map(item => item.path), rounds: 2, intervalMs: 0, continueOnFailure: true,
  });
  assert.equal(started.status, 202);
  assert.equal(started.body.running, true);

  const done = await waitFor(post, state => !state.running);
  assert.equal(done.counts.completed, 4);
  assert.equal(done.counts.passed, 2);
  assert.equal(done.counts.failed, 2);
  assert.equal(done.stopReason, 'complete');

  const login = done.items.find(item => item.name === '登录并下单');
  const refund = done.items.find(item => item.name === '退款流程');
  assert.deepEqual(login.runs.map(run => run.status), ['passed', 'passed']);
  assert.deepEqual(refund.runs.map(run => run.status), ['failed', 'failed']);
  assert.equal(refund.last.failure.code, 'ASSERTION_FALSE');
  assert.equal(refund.last.failure.category, 'assertion');
  assert.equal(refund.last.failure.stepId, refund.last.entries[1].id);
  assert.deepEqual(refund.last.failure.expected, { property: 'text', equals: '退款成功' });
  assert.equal(refund.last.failure.actual, '待退款');
  assert.match(refund.last.report, /^round-\d\d-\d\d\/report\.json$/);
  assert.ok(Array.isArray(refund.last.steps), 'a failed run keeps its step results in the summary');
  assert.equal(login.last.steps, undefined, 'a passed run does not duplicate its steps into the summary');
  assert.equal(refund.runs[0].round, 1);
  assert.equal(refund.runs[1].round, 2);

  // Rounds are the outer loop: both workflows run before round two starts.
  const logged = (await readFile(log, 'utf8')).trim().split('\n');
  const queue = listed.body.items.map(item => item.name);
  assert.deepEqual(logged, [...queue, ...queue]);

  assert.equal(done.log.length, 4);
  const failedRun = done.log.find(entry => entry.name === '退款流程' && entry.round === 1);
  assert.equal(failedRun.status, 'failed');
  assert.equal(failedRun.failure.category, 'assertion');
  assert.equal(done.firstFailure.item, '退款流程');
  assert.equal(done.firstFailure.failure.code, 'ASSERTION_FALSE');
  assert.equal(done.failureCounts.assertion, 2);

  const summary = JSON.parse(await readFile(done.summaryPath, 'utf8'));
  assert.equal(summary.format, 'cuekeeper-workbench-batch');
  assert.equal(summary.version, 2);
  assert.equal(summary.status, 'failed');
  assert.equal(summary.counts.completed, 4);
  assert.equal(summary.items.length, 2);
  assert.ok(summary.items.every(item => item.runs.length === 2));
  assert.equal(summary.firstFailure.item, '退款流程');
  assert.match(summary.host.driver, /^cuekeeper-capture --driver /);
  assert.match(summary.items[0].reproduce, /^cuekeeper run /);
  const summaryRefund = summary.items.find(item => item.name === '退款流程');
  assert.equal(summaryRefund.runs[0].failure.category, 'assertion');
  assert.ok(summaryRefund.runs[0].report.endsWith('/report.json'));
  assert.ok(workbenchBatchCheck.Check(summary), 'the written summary matches the published schema');

  // The per-run report the CLI wrote is readable through the guarded endpoint.
  const report = await post('batch/report', { path: refund.last.reportPath });
  assert.equal(report.status, 200);
  assert.equal(report.body.status, 'failed');
  assert.equal(report.body.entries[1].code, 'ASSERTION_FALSE');

  const outside = await post('batch/report', { path: join(directory, 'flow.json') });
  assert.equal(outside.status, 400);
});

test('stopping a batch keeps finished rows and never starts another round', async t => {
  const { root, directory } = await fixture(t);
  const { stub } = await stubCli(t, root);
  const { post } = await server(t, { root, stub, directory });
  const listed = await post('batch/state', {});
  await post('batch/start', {
    items: listed.body.items.map(item => item.path), rounds: 10, intervalMs: 150, continueOnFailure: true,
  });
  const stopped = await post('batch/stop', {});
  assert.equal(stopped.status, 200);
  assert.equal(stopped.body.stopped, true);

  const done = await waitFor(post, state => !state.running);
  assert.equal(done.stopReason, 'operator');
  assert.ok(done.counts.completed < 20, 'the stop ends the queue instead of finishing every round');
  assert.ok(done.items.every(item => item.runs.length <= 10));
});

test('one overlay covers the whole batch while the per-row replays stay silent', async t => {
  const { root, directory } = await fixture(t);
  const { stub, argvLog } = await stubCli(t, root);
  const overlay = { started: 0, stopped: 0, cancel: undefined };
  const { post } = await server(t, { root, stub, directory }, {
    startIndicator: onCancel => {
      overlay.started += 1;
      overlay.cancel = onCancel;
      return { stop() { overlay.stopped += 1; } };
    },
  });
  const listed = await post('batch/state', {});
  assert.equal(overlay.started, 0, 'opening the queue shows no overlay');

  await post('batch/start', {
    items: listed.body.items.map(item => item.path), rounds: 3, intervalMs: 80, continueOnFailure: true,
  });
  assert.equal(overlay.started, 1, 'the batch creates exactly one overlay at start');

  await waitFor(post, state => state.counts.completed >= 1 && state.running);
  assert.equal(overlay.stopped, 0, 'the overlay keeps covering the batch after the first row finished');

  const done = await waitFor(post, state => !state.running);
  assert.equal(done.counts.completed, 6);
  assert.equal(overlay.stopped, 1, 'the overlay is removed when the batch finishes');
  assert.equal(overlay.started, 1, 'no overlay is created per row');

  const argv = (await readFile(argvLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(argv.length, 6);
  assert.ok(argv.every(args => args.includes('--no-indicator')),
    'each row suppresses its own overlay so only the batch edge is on screen');
});

test('⌃⌥X on the batch overlay stops the whole queue', async t => {
  process.env.CUEKEEPER_BATCH_DELAY = '120';
  t.after(() => { delete process.env.CUEKEEPER_BATCH_DELAY; });
  const { root, directory } = await fixture(t);
  const { stub } = await stubCli(t, root);
  const overlay = { started: 0, stopped: 0, cancel: undefined };
  const { post } = await server(t, { root, stub, directory }, {
    startIndicator: onCancel => {
      overlay.started += 1;
      overlay.cancel = onCancel;
      return { stop() { overlay.stopped += 1; } };
    },
  });
  const listed = await post('batch/state', {});
  await post('batch/start', {
    items: listed.body.items.map(item => item.path), rounds: 10, intervalMs: 0, continueOnFailure: true,
  });
  await waitFor(post, state => state.counts.completed >= 1);
  assert.equal(typeof overlay.cancel, 'function', 'the overlay receives a cancel handler');
  overlay.cancel();

  const done = await waitFor(post, state => !state.running);
  assert.equal(done.stopReason, 'operator', 'the overlay cancel ends the batch like the stop button');
  assert.ok(done.counts.completed < 20, 'the remaining rounds never start');
  assert.equal(overlay.stopped, 1);
});

test('a failing row stops the batch when the operator chose that policy', async t => {
  const { root, directory } = await fixture(t);
  const { stub } = await stubCli(t, root);
  const { post } = await server(t, { root, stub, directory });
  const listed = await post('batch/state', {});
  const refund = listed.body.items.find(item => item.name === '退款流程');
  const login = listed.body.items.find(item => item.name === '登录并下单');
  const started = await post('batch/start', {
    items: [refund.path, login.path], rounds: 5, intervalMs: 0, continueOnFailure: false,
  });
  assert.equal(started.status, 202);

  const done = await waitFor(post, state => !state.running);
  assert.equal(done.stopReason, 'failure');
  assert.equal(done.status, 'failed');
  assert.equal(done.counts.completed, 1, 'the failing row ends the queue before the next item starts');
  assert.equal(done.items.find(item => item.name === '登录并下单').runs.length, 0);
});

test('the summary is rewritten after every run, so a crash keeps finished rows', async t => {
  const { root, directory } = await fixture(t);
  const { stub } = await stubCli(t, root);
  const { post } = await server(t, { root, stub, directory });
  const listed = await post('batch/state', {});
  const login = listed.body.items.find(item => item.name === '登录并下单');
  const started = await post('batch/start', {
    items: [login.path], rounds: 3, intervalMs: 800, continueOnFailure: true,
  });
  assert.equal(started.status, 202);

  const running = await waitFor(post, state => state.counts.completed >= 1);
  await sleep(150);
  const partial = JSON.parse(await readFile(running.summaryPath, 'utf8'));
  assert.equal(partial.status, 'running');
  assert.ok(partial.counts.completed >= 1, 'the first finished row is already on disk while the batch runs');
  const partialItem = partial.items.find(item => item.name === '登录并下单');
  assert.equal(partialItem.runs.length, partial.counts.completed);

  await post('batch/stop', {});
  const done = await waitFor(post, state => !state.running);
  const final = JSON.parse(await readFile(done.summaryPath, 'utf8'));
  assert.notEqual(final.status, 'running');
  assert.ok(final.counts.completed >= partial.counts.completed);
  assert.equal(final.counts.completed, done.counts.completed);
});

test('a queued workflow opens in the editor without resetting the queue', async t => {
  const { root, directory } = await fixture(t);
  const { stub } = await stubCli(t, root);
  const { post } = await server(t, { root, stub, directory });
  const listed = await post('batch/state', {});
  const item = listed.body.items.find(entry => entry.name === '登录并下单');

  const opened = await post('batch/open', { path: item.path });
  assert.equal(opened.status, 200);
  assert.equal(opened.body.name, '登录并下单');
  assert.match(opened.body.directory, /run$/);

  const after = await post('batch/state', {});
  assert.equal(after.body.items.length, 2, 'the queue is still there after editing one workflow');

  const outside = await post('batch/open', { path: join(directory, 'flow.json') });
  assert.equal(outside.status, 400);
});

test('an interactive root step is refused before the batch starts', async t => {
  const { root, directory } = await fixture(t);
  const { stub } = await stubCli(t, root);
  const shell = privilegeMode => ({
    version: 1, id: `root-${privilegeMode}`, name: `root ${privilegeMode}`,
    target: { app: 'com.apple.finder', window: 'Finder' },
    steps: [{
      id: 'whoami-root', kind: 'shell', argv: ['/usr/bin/id', '-u'],
      privilege: 'root', privilegeMode, expectedExitCode: 0,
    }],
  });
  await writeJson(join(directory, 'test-3333.test.json'), shell('prompt'));
  await writeJson(join(directory, 'test-4444.test.json'), shell('keychain'));
  const { post } = await server(t, { root, stub, directory });
  const listed = await post('batch/state', {});
  const prompt = listed.body.items.find(item => item.name === 'root prompt');
  const keychain = listed.body.items.find(item => item.name === 'root keychain');
  assert.equal(prompt.rootPrompt, true);
  assert.equal(prompt.root, true);
  assert.equal(keychain.rootPrompt, false, 'keychain root steps can run unattended');
  assert.equal(keychain.root, true);

  const refused = await post('batch/start', { items: [prompt.path], rounds: 1, intervalMs: 0 });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error, 'ROOT_PROMPT_ITEM');
  assert.match(refused.body.message, /keychain/);
});

test('an unattended batch refuses a manual checkpoint and an unknown path', async t => {
  const { root, directory } = await fixture(t);
  const { stub } = await stubCli(t, root);
  // A saved v2 revision whose step list waits for a person.
  const scope = { kind: 'window', app: 'com.apple.TextEdit', windowKey: 'notes', windowTitle: 'QA Notes' };
  await writeJson(join(directory, 'flow.edited-checkpoint.json'), {
    version: 2, id: 'checkpoint-flow', name: '人工检查点流程',
    steps: [
      { id: 'wait-start', kind: 'wait', scope, check: { kind: 'window_exists', equals: true }, timeoutMs: 15000 },
      {
        id: 'auth', kind: 'manual_checkpoint', scope, triggerStepId: 'wait-start', reason: 'secure_input',
        resume: { scope, check: { kind: 'window_exists', equals: true } }, timeoutMs: 60000,
      },
    ],
  });
  const { post } = await server(t, { root, stub, directory });
  const listed = await post('batch/state', {});
  const checkpoint = listed.body.items.find(item => item.name === '人工检查点流程');
  assert.ok(checkpoint, 'the v2 revision is visible in the queue');
  assert.equal(checkpoint.checkpoint, true);
  assert.equal(checkpoint.version, 2);

  const refused = await post('batch/start', { items: [checkpoint.path], rounds: 1, intervalMs: 0 });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error, 'CHECKPOINT_ITEM');

  const unknown = await post('batch/start', { items: [join(directory, 'nope.json')], rounds: 1, intervalMs: 0 });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.body.error, 'UNKNOWN_ITEM');

  const empty = await post('batch/start', { items: [], rounds: 1, intervalMs: 0 });
  assert.equal(empty.status, 400);
  assert.equal(empty.body.error, 'NO_SELECTION');
});

test('the batch view is served with the workbench assets', async t => {
  const { root, directory } = await fixture(t);
  const { stub } = await stubCli(t, root);
  const { post, url } = await server(t, { root, stub, directory });
  assert.equal((await post('batch/state', {})).status, 200);
  const page = await (await fetch(`${url}/`)).text();
  assert.match(page, /批量运行/);
  const script = await fetch(`${url}/batch.js`);
  assert.equal(script.status, 200);
  assert.match(await script.text(), /createBatchView/);
});

test('the batch form defaults to 3 rounds while explicit rounds still pass through', async t => {
  // The only default lives in the page: the API requires rounds explicitly.
  const html = await readFile(new URL('../workbench/index.html', import.meta.url), 'utf8');
  const field = /<input id="batch-rounds"[^>]*>/.exec(html)?.[0] ?? '';
  assert.match(field, /value="3"/, 'an untouched form runs 3 rounds');
  assert.match(field, /min="1"/, 'the lower bound stays 1');
  assert.match(field, /max="500"/, 'the upper bound stays 500');

  const { root, directory } = await fixture(t);
  const { stub } = await stubCli(t, root);
  const { post } = await server(t, { root, stub, directory });
  const listed = await post('batch/state', {});
  const started = await post('batch/start', {
    items: listed.body.items.map(item => item.path), rounds: 5, intervalMs: 0, continueOnFailure: true,
  });
  assert.equal(started.status, 202);
  assert.equal(started.body.config.rounds, 5, 'the operator-filled value is not replaced by the default');
  assert.equal(started.body.counts.planned, listed.body.items.length * 5);

  const done = await waitFor(post, state => !state.running);
  assert.equal(done.counts.completed, listed.body.items.length * 5, 'every explicit round runs');

  // Changing the default did not move the validation range.
  for (const rounds of [0, 501, 2.5]) {
    const refused = await post('batch/start', { items: [listed.body.items[0].path], rounds, intervalMs: 0 });
    assert.equal(refused.status, 400);
    assert.equal(refused.body.error, 'BAD_ROUNDS');
  }
});
