import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { flowV2Check } from '@cuekeeper/shared/contracts-v2';
import { crop, encodePng } from '../dist/png.js';
import { startWorkbench } from '../dist/workbench.js';
import { installWorkbenchPage } from './support/workbench-dom.mjs';

// The screenshot assertion is built in the real insert dialog: pick the window,
// capture it once, drag (or type) a region, and save the crop as the baseline.
// The DOM stand-in renders the same controls the operator sees, and the server
// call persists the same file the CLI later compares with.

const tick = (ms = 80) => new Promise(resolve => setTimeout(resolve, ms));
const dialog = document => document.getElementById('dialog');
const buttonByText = (node, text) => node.querySelectorAll('button').find(candidate =>
  [candidate.textContent.trim(), candidate.getAttribute('aria-label'), candidate.getAttribute('title')]
    .includes(text));

async function waitFor(predicate, message, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await tick(25);
  }
  throw new Error(message);
}

async function recording(root) {
  const flow = JSON.parse(await readFile(
    new URL('../../examples/global-two-apps.flow.json', import.meta.url), 'utf8'));
  flow.id = 'screenshot-ui';
  flow.name = '截图断言弹窗夹具';
  assert.deepEqual([...flowV2Check.Errors(flow)], [], 'the fixture is a valid version 2 flow');
  const directory = join(root, 'run');
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'flow.json'), JSON.stringify(flow, null, 2));
  return { directory, flow };
}

test('the insert dialog captures a window and saves the dragged region', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cuekeeper-screenshot-ui-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { directory, flow } = await recording(root);
  const full = { width: 4, height: 4, data: new Uint8Array(4 * 4 * 4) };
  for (let index = 0; index < 16; index++) full.data.set([10 + index, 20, 30, 255], index * 4);
  let captured;
  const cancellation = new AbortController();
  const started = await startWorkbench({
    directory, port: 0, library: join(root, 'library'),
    allowLive: false, allowShell: false, signal: cancellation.signal,
    captureWindow: async scope => { captured = scope; return encodePng(full); },
  });
  t.after(async () => { cancellation.abort(); await started.closed; });

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const target = typeof url === 'string' && url.startsWith('/') ? started.url + url : url;
    return realFetch(target, {
      ...init, headers: { ...(init.headers ?? {}), origin: started.url },
    });
  };
  t.after(() => { globalThis.fetch = realFetch; });
  const RealImage = globalThis.Image;
  globalThis.Image = class {
    set src(value) { this._src = value; queueMicrotask(() => this.onload?.()); }
    get src() { return this._src; }
  };
  t.after(() => { globalThis.Image = RealImage; });

  const document = installWorkbenchPage();
  await import(`../workbench/app.js?screenshot-ui=${Date.now()}`);
  await new Promise(resolve => setTimeout(resolve, 30));

  buttonByText(document, '插入步骤').click();
  await tick();
  const modal = dialog(document);
  const selects = modal.querySelectorAll('select');
  const kind = selects[0];
  kind.value = 'assert';
  kind.onchange?.();

  // A window assertion offers 区域截图; an inserted assertion starts on the
  // element target, so switch the target kind to window first.
  const targetKind = modal.querySelectorAll('select')
    .find(node => [...node.options].some(option => option.value === 'window'));
  targetKind.value = 'window';
  targetKind.onchange?.();

  // The property select is the one that carries 区域截图, wherever the element
  // picker sits in the dialog.
  const property = modal.querySelectorAll('select')
    .find(node => [...node.options].some(option => option.value === 'screenshot'));
  assert.ok(property, 'a window assertion offers 区域截图');
  property.value = 'screenshot';
  property.onchange?.();

  const capture = buttonByText(modal, '抓取窗口截图');
  assert.ok(capture && capture.hidden === false, 'the capture entry is visible');
  capture.click();

  const regionBox = modal.querySelector('.baseline-region');
  const [x, y, width, height] = regionBox.querySelectorAll('input');
  await waitFor(() => width.value === '4', 'the capture fills the region with the full frame');
  assert.equal(captured.kind, 'window');
  assert.deepEqual(captured, flow.steps.at(-1).scope,
    'the capture names the anchor step window');

  for (const [input, value] of [[x, '1'], [y, '1'], [width, '2'], [height, '2']]) {
    input.value = value;
    input.oninput?.();
  }
  const form = modal.children.find(node => node.tagName === 'FORM');
  await form.onsubmit({ preventDefault() {} });
  // v2 edits live in the working revision next to the recording, never in the
  // imported flow.json; the page state is the authoritative copy.
  const readState = async () => {
    const response = await realFetch(`${started.url}/api/state`, {
      method: 'POST',
      headers: { origin: started.url, 'content-type': 'application/json', 'x-cuekeeper-workbench': '1' },
      body: '{}',
    });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    return body.session;
  };
  await waitFor(async () => (await readState()).v2.flow.steps.length === flow.steps.length + 1,
    'the assertion was inserted');

  const steps = (await readState()).v2.flow.steps;
  const step = steps.at(-1);
  assert.equal(step.kind, 'assert');
  assert.deepEqual(step.check.expect.region, { x: 1, y: 1, width: 2, height: 2 });
  assert.equal(step.check.expect.property, 'screenshot');
  assert.equal(step.check.expect.baseline.frameWidth, 4);
  assert.equal(step.check.expect.baseline.frameHeight, 4);
  const baseline = await readFile(join(directory, 'baselines', `${step.check.expect.baseline.sha256}.png`));
  assert.ok(baseline.equals(Buffer.from(encodePng(crop(full, 1, 1, 2, 2)))),
    'the saved baseline is exactly the selected crop');
  assert.equal(dialog(document).open, false, 'the dialog closes after saving');
});
