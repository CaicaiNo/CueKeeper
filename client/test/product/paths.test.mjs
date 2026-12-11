import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import {
  cliPath, fakeTextEditDriver, productEnv, repoRoot, runCli, tempRoot,
} from './support.mjs';

// The paths around the single replay: the batch driver and the MCP authoring
// bridge. Both stay offline; the batch desktop is the same fake TextEdit driver
// the replay tests use, and MCP initialize/tools/list never leave the bridge.

const windowTitle = 'Cuekeeper-M1.txt';

function batchFixture(t) {
  const root = tempRoot(t, 'batch');
  // The library file wraps the definition with its own version field; a flow
  // embeds the bare behavior object.
  const { version: _version, ...behavior } = JSON.parse(
    readFileSync(join(repoRoot, 'examples', 'type.behavior.json'), 'utf8'));
  const testPath = join(root, 'batch.flow.json');
  const dataPath = join(root, 'rows.json');
  const snapshot = join(repoRoot, 'examples', 'textedit.snapshot.json');
  const item = {
    version: 1,
    id: 'batch-textedit',
    name: 'Batch TextEdit',
    target: { app: 'com.apple.TextEdit', window: windowTitle },
    behaviors: [behavior],
    steps: [{ id: 'fill', kind: 'behavior', behavior: behavior.id, args: { note: 'placeholder' } }],
  };
  const table = {
    version: 1,
    columns: ['fill.note'],
    rows: [{ 'fill.note': 'first row' }, { 'fill.note': 'second row' }],
  };
  return { root, testPath, dataPath, snapshot, item, table };
}

test('run --data replays every row against the fake desktop', t => {
  const { root, testPath, dataPath, snapshot, item, table } = batchFixture(t);
  writeFileSync(testPath, `${JSON.stringify(item, null, 2)}\n`);
  writeFileSync(dataPath, `${JSON.stringify(table, null, 2)}\n`);

  // A dry run resolves every row without a desktop read of any kind.
  const dry = runCli(['run', testPath, '--data', dataPath, '--dry-run',
    '--snapshot', snapshot, '--json'], { env: productEnv(root) });
  assert.equal(dry.code, 0, dry.stderr || dry.stdout);
  assert.equal(dry.json.ok, true);
  assert.deepEqual(dry.json.data.counts,
    { total: 2, passed: 2, failed: 0, blocked: 0, notCompleted: 0 });
  assert.equal(dry.json.data.mode, 'dry-run');

  // The live batch uses the same fake desktop: each row types its own cell.
  const driver = fakeTextEditDriver(root, { windowTitle });
  const reportPath = join(root, 'batch.json');
  const live = runCli(['run', testPath, '--data', dataPath, '--report', reportPath, '--json'], {
    env: productEnv(root, { CUEKEEPER_TEST_DRIVER: driver.path }),
  });
  assert.equal(live.code, 0, live.stderr || live.stdout);
  assert.equal(live.json.ok, true);
  const summary = live.json.data;
  assert.equal(summary.mode, 'replay');
  assert.deepEqual(summary.counts,
    { total: 2, passed: 2, failed: 0, blocked: 0, notCompleted: 0 });
  assert.deepEqual(summary.rows.map(row => row.parameters), [
    { 'fill.note': 'first row' }, { 'fill.note': 'second row' },
  ]);
  for (const row of summary.rows) {
    const report = JSON.parse(readFileSync(join(root, row.report), 'utf8'));
    assert.equal(report.status, 'passed');
    assert.deepEqual(report.entries.map(entry => entry.status), ['passed']);
  }
  const typed = driver.calls().filter(call => call.command === 'type').map(call => call.input);
  assert.deepEqual(typed, ['first row', 'second row']);
});

test('the MCP bridge answers initialize and tools/list without the app', async t => {
  const root = tempRoot(t, 'mcp');
  const configPath = join(root, 'mcp.json');
  const answers = [];
  const child = spawn(process.execPath, [cliPath, 'mcp'], {
    cwd: repoRoot,
    env: productEnv(root, { CUEKEEPER_MCP_CONFIG: configPath }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('line', line => {
    try {
      answers.push(JSON.parse(line));
    } catch {
      // Ignore a partial diagnostic line; the JSON-RPC answers are complete lines.
    }
  });
  const waitFor = async count => {
    const deadline = Date.now() + 5000;
    while (answers.length < count && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(answers.length >= count, `expected ${count} answers, got ${answers.length}`);
  };

  const send = message => child.stdin.write(`${JSON.stringify(message)}\n`);
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  await waitFor(1);
  assert.equal(answers[0].result.serverInfo.name, 'cuekeeper');
  assert.equal(answers[0].result.protocolVersion, '2025-06-18');
  assert.deepEqual(answers[0].result.capabilities, { tools: { listChanged: false } });

  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  await waitFor(2);
  const tools = answers[1].result.tools;
  const names = tools.map(tool => tool.name);
  assert.ok(names.includes('cuekeeper_create_flow'));
  assert.ok(names.includes('cuekeeper_guide'));
  for (const tool of tools) {
    assert.equal(typeof tool.name, 'string');
    assert.equal(typeof tool.description, 'string');
    assert.equal(typeof tool.inputSchema, 'object');
  }
  // Both methods are local: no app endpoint was discovered or written.
  assert.equal(existsSync(configPath), false);

  child.stdin.end();
  const exit = await new Promise(resolve => child.once('exit', code => resolve(code)));
  assert.equal(exit, 0);
});
