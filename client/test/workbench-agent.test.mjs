import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startWorkbench } from '../dist/workbench.js';

test('the workbench exposes agent status/start/stop without exposing the token', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cuekeeper-workbench-agent-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const configPath = join(root, 'agent.json');
  writeFileSync(configPath, JSON.stringify({
    version: 1, server: 'http://127.0.0.1:1', clientId: 'cli_workbench', token: 'secret-token',
    name: 'Workbench test', enrolledAt: new Date().toISOString(),
  }), { mode: 0o600 });
  const fake = join(root, 'fake-agent-cli.mjs');
  const argvFile = join(root, 'agent-argv.json');
  writeFileSync(fake, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));
console.log("agent-ready");
setInterval(() => {}, 1000);
`, { mode: 0o700 });
  const cancellation = new AbortController();
  const started = await startWorkbench({
    port: 0, allowLive: false, allowShell: true, allowSudo: false,
    signal: cancellation.signal, agentConfigPath: configPath, cliPath: fake,
  });
  t.after(async () => { cancellation.abort(); await started.closed; });
  const post = async (route, body = {}) => {
    const response = await fetch(`${started.url}/api/${route}`, {
      method: 'POST',
      headers: { origin: started.url, 'content-type': 'application/json', 'x-cuekeeper-workbench': '1' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const initial = await post('agent/state');
  assert.equal(initial.status, 200);
  assert.equal(initial.body.configured, true);
  assert.equal(initial.body.running, false);
  assert.equal(initial.body.clientId, 'cli_workbench');
  assert.doesNotMatch(JSON.stringify(initial.body), /secret-token/);
  const running = await post('agent/start', { allowShell: true });
  assert.equal(running.status, 200);
  assert.equal(running.body.running, true);
  assert.doesNotMatch(JSON.stringify(running.body), /secret-token/);
  let argv;
  for (let attempt = 0; attempt < 40 && argv === undefined; attempt += 1) {
    try { argv = JSON.parse(readFileSync(argvFile, 'utf8')); } catch { await new Promise(resolve => setTimeout(resolve, 25)); }
  }
  assert.ok(argv.includes('--allow-shell'));
  assert.ok(argv.includes('--auto-update'));
  const stopped = await post('agent/stop');
  assert.equal(stopped.status, 200);
  assert.equal(stopped.body.running, false);
});
