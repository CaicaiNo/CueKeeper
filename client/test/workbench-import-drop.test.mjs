import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startWorkbench } from '../dist/workbench.js';
import { installWorkbenchPage } from './support/workbench-dom.mjs';

const tick = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));

function flow(id, name) {
  return {
    version: 2, id, name,
    steps: [{
      id: 'activate', kind: 'activate_app',
      scope: { kind: 'app', app: 'com.apple.TextEdit' },
    }],
  };
}

test('a native drop marks the overlay and imports the folder through /api/import', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cuekeeper-import-drop-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = join(root, 'first');
  const dropped = join(root, 'dropped');
  await mkdir(first);
  await mkdir(dropped);
  await writeFile(join(first, 'flow.json'), JSON.stringify(flow('first', '起始会话'), null, 2));
  await writeFile(join(dropped, 'flow.json'), JSON.stringify(flow('dropped', '拖入会话'), null, 2));

  const cancellation = new AbortController();
  const started = await startWorkbench({
    directory: first, port: 0, library: join(root, 'library'),
    allowLive: false, allowShell: false, signal: cancellation.signal,
  });
  t.after(async () => { cancellation.abort(); await started.closed; });

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const target = typeof url === 'string' && url.startsWith('/') ? started.url + url : url;
    return realFetch(target, { ...init, headers: { ...(init.headers ?? {}), origin: started.url } });
  };
  t.after(() => { globalThis.fetch = realFetch; });

  const document = installWorkbenchPage();
  await import(`../workbench/app.js?drop=${Date.now()}`);
  await tick(50);

  const overlay = document.getElementById('drop-overlay');
  assert.ok(overlay, 'the drop overlay is in the page');
  assert.equal(overlay.hidden, true);
  globalThis.window.cuekeeperDragActive(true);
  assert.equal(overlay.hidden, false, 'dragging in marks the overlay');
  globalThis.window.cuekeeperDragActive(false);
  assert.equal(overlay.hidden, true);

  globalThis.window.cuekeeperImportPath(dropped);
  const deadline = Date.now() + 3000;
  while (document.getElementById('session-name').textContent !== '拖入会话' && Date.now() < deadline) {
    await tick(20);
  }
  assert.equal(document.getElementById('session-name').textContent, '拖入会话');
  assert.equal(overlay.hidden, true, 'a completed drop clears the overlay');
});
