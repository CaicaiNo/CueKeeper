import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startWorkbench } from '../dist/workbench.js';

const flow = {
  version: 2,
  id: 'mcp-created',
  name: 'MCP created',
  steps: [{
    id: 'activate', kind: 'activate_app',
    scope: { kind: 'app', app: 'com.apple.TextEdit' },
  }],
};

async function boot(t, mcp) {
  const root = await mkdtemp(join(tmpdir(), 'cuekeeper-workbench-mcp-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'run');
  await (await import('node:fs/promises')).mkdir(directory, { recursive: true });
  await (await import('node:fs/promises')).writeFile(
    join(directory, 'flow.json'),
    await readFile(new URL('../../examples/global-two-apps.flow.json', import.meta.url), 'utf8'),
  );
  const cancellation = new AbortController();
  const started = await startWorkbench({
    directory, port: 0, library: join(root, 'library'), allowLive: false,
    allowShell: false, signal: cancellation.signal,
    ...(mcp === undefined ? {} : { mcp }),
  });
  t.after(async () => { cancellation.abort(); await started.closed; });
  return { root, started };
}

const call = (started, token, tool, args = {}) => fetch(`${started.url}/mcp`, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    ...(token === undefined ? {} : { 'x-cuekeeper-mcp': token }),
  },
  body: JSON.stringify({ tool, args }),
});

test('the app endpoint authors a flow and publishes a private bridge config', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cuekeeper-mcp-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configPath = join(root, 'mcp.json');
  const stateRoot = join(root, 'state');
  const { started } = await boot(t, { token: 'test-token', configPath, stateRoot });

  const denied = await call(started, undefined, 'cuekeeper_validate_flow', { flow });
  assert.equal(denied.status, 403);

  const response = await call(started, 'test-token', 'cuekeeper_create_flow', { flow });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true, JSON.stringify(body));
  assert.match(body.result.path, /mcp-created\/flow\.json$/);
  assert.deepEqual(JSON.parse(await readFile(body.result.path, 'utf8')), flow);

  const config = JSON.parse(await readFile(configPath, 'utf8'));
  assert.equal(config.url, `${started.url}/mcp`);
  assert.equal(config.token, 'test-token');
  const mode = (await stat(configPath)).mode & 0o777;
  assert.equal(mode & 0o077, 0, `config mode ${mode.toString(8)} must not be group/world readable`);
});

test('a workbench without mcp does not expose the endpoint', async t => {
  const { started } = await boot(t);
  const response = await call(started, 'anything', 'cuekeeper_guide');
  assert.equal(response.status, 404);
});
