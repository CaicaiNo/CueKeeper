import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Fault } from '@cuekeeper/shared/locator';
import { crop, encodePng } from '../dist/png.js';
import { startWorkbench } from '../dist/workbench.js';

const examplePath = name => new URL(`../../examples/${name}`, import.meta.url);

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'cuekeeper-shot-baseline-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'run');
  await mkdir(directory);
  await copyFile(examplePath('global-two-apps.flow.json'), join(directory, 'flow.json'));
  const cancellation = new AbortController();
  const { url, closed } = await startWorkbench({
    port: 0, allowLive: false, library: join(root, 'library'), signal: cancellation.signal,
    ...options,
  });
  t.after(async () => { cancellation.abort(); await closed; });
  async function post(route, payload, status = 200) {
    const response = await fetch(`${url}/api/${route}`, {
      method: 'POST',
      headers: { origin: url, 'content-type': 'application/json', 'x-cuekeeper-workbench': '1' },
      body: JSON.stringify(payload),
    });
    const body = await response.json();
    assert.equal(response.status, status, JSON.stringify(body));
    return body;
  }
  const session = await post('import', { directory });
  return { root, directory, session, post };
}

test('the v2 editor captures a window and saves the selected region as a baseline', async t => {
  const full = { width: 4, height: 4, data: new Uint8Array(4 * 4 * 4) };
  for (let index = 0; index < 16; index++) full.data.set([10 + index, 20, 30, 255], index * 4);
  let captured;
  const { directory, session, post } = await fixture(t, {
    captureWindow: async scope => { captured = scope; return encodePng(full); },
  });

  const scope = {
    kind: 'window', app: 'com.apple.TextEdit', windowKey: 'notes', windowTitle: 'QA Notes',
  };
  const capture = await post('v2/capture-window', { session: session.id, scope });
  assert.deepEqual(captured, scope, 'the driver is asked for the assertion window only');
  assert.equal(capture.width, 4);
  assert.equal(capture.height, 4);
  assert.equal(capture.png, Buffer.from(encodePng(full)).toString('base64'));

  const region = { x: 1, y: 1, width: 2, height: 2 };
  const saved = await post('v2/baseline', { session: session.id, png: capture.png, region }, 201);
  assert.equal(saved.frameWidth, 4);
  assert.equal(saved.frameHeight, 4);
  assert.deepEqual(saved.region, region);
  const written = await readFile(join(directory, 'baselines', `${saved.sha256}.png`));
  assert.ok(Buffer.from(written).equals(Buffer.from(encodePng(crop(full, 1, 1, 2, 2)))),
    'the baseline file holds exactly the selected crop');

  // A region outside the frame and an incomplete window scope are refused.
  await post('v2/baseline', {
    session: session.id, png: capture.png, region: { x: 3, y: 0, width: 2, height: 2 },
  }, 400);
  await post('v2/capture-window', { session: session.id, scope: { kind: 'window', app: 'x' } }, 400);
});

test('a missing Screen Recording grant keeps its code on the capture response', async t => {
  const { session, post } = await fixture(t, {
    captureWindow: async () => {
      throw new Fault('PERM_DENIED', 'Screen Recording permission is required to capture window w-1');
    },
  });
  const body = await post('v2/capture-window', {
    session: session.id,
    scope: { kind: 'window', app: 'com.apple.TextEdit', windowKey: 'notes', windowTitle: 'QA Notes' },
  }, 400);
  assert.equal(body.code, 'PERM_DENIED');
});
