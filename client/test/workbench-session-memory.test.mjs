import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startWorkbench } from '../dist/workbench.js';

function flow(id, name) {
  return {
    version: 2, id, name,
    steps: [{
      id: 'activate', kind: 'activate_app',
      scope: { kind: 'app', app: 'com.apple.TextEdit' },
    }],
  };
}

async function runDirectory(root, name) {
  const directory = join(root, name);
  await mkdir(directory);
  await writeFile(join(directory, 'flow.json'), JSON.stringify(flow(name, name), null, 2));
  return directory;
}

async function post(url, route, body = {}) {
  const response = await fetch(`${url}/api/${route}`, {
    method: 'POST',
    headers: {
      origin: url, 'content-type': 'application/json', 'x-cuekeeper-workbench': '1',
    },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  return result;
}

test('the app shell reopens the exact flow it imported after a restart', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cuekeeper-session-memory-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = await runDirectory(root, 'first');
  const second = await runDirectory(root, 'second');
  const state = join(root, 'state', 'workbench-session.json');
  const library = join(root, 'library');

  const firstRun = new AbortController();
  const server = await startWorkbench({
    port: 0, allowLive: false, library, sessionState: state,
    defaultDirectory: first, signal: firstRun.signal,
  });
  const initial = await post(server.url, 'state');
  assert.equal(initial.session?.name, 'first', 'the newest/default directory opens on first launch');

  const imported = await post(server.url, 'import', { directory: join(second, 'flow.json') });
  assert.equal(imported.name, 'second');
  assert.deepEqual(JSON.parse(await readFile(state, 'utf8')), {
    version: 1, session: join(second, 'flow.json'),
  });
  firstRun.abort();
  await server.closed;

  const nextRun = new AbortController();
  const restarted = await startWorkbench({
    port: 0, allowLive: false, library, sessionState: state, signal: nextRun.signal,
  });
  t.after(async () => { nextRun.abort(); await restarted.closed; });
  const restored = await post(restarted.url, 'state');
  assert.equal(restored.session?.name, 'second');
  assert.equal(restored.session?.directory, await realpath(second));
});

test('a stale remembered path falls back to the default directory', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cuekeeper-session-memory-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fallback = await runDirectory(root, 'fallback');
  const state = join(root, 'state', 'workbench-session.json');
  await mkdir(join(root, 'state'));
  await writeFile(state, JSON.stringify({
    version: 1, session: join(root, 'gone', 'flow.json'),
  }));

  const cancellation = new AbortController();
  const server = await startWorkbench({
    port: 0, allowLive: false, library: join(root, 'library'),
    sessionState: state, defaultDirectory: fallback, signal: cancellation.signal,
  });
  t.after(async () => { cancellation.abort(); await server.closed; });

  const current = await post(server.url, 'state');
  assert.equal(current.session?.name, 'fallback');
});
