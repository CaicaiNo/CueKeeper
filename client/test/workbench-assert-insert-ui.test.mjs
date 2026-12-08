import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { flowV2Check } from '@cuekeeper/shared/contracts-v2';
import { startWorkbench } from '../dist/workbench.js';
import { installWorkbenchPage } from './support/workbench-dom.mjs';

// An element assertion is built in the real insert dialog: the dialog reads one
// read-only snapshot of the window it is about to write, the operator picks a
// control, and the inserted step names that element. Nothing is clicked,
// focused or typed into by the pick.

const tick = (ms = 80) => new Promise(resolve => setTimeout(resolve, ms));
const dialog = document => document.getElementById('dialog');
const picker = document => document.getElementById('v2-pick-dialog');
const buttonByText = (node, text) => node.querySelectorAll('button').find(candidate =>
  [candidate.textContent.trim(), candidate.getAttribute('aria-label'), candidate.getAttribute('title')]
    .includes(text));
const submit = async modal => {
  const form = modal.children.find(node => node.tagName === 'FORM');
  assert.ok(form, 'the dialog has a form');
  await form.onsubmit({ preventDefault() {} });
};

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
  flow.id = 'assert-insert-ui';
  flow.name = '元素断言插入夹具';
  assert.deepEqual([...flowV2Check.Errors(flow)], [], 'the fixture is a valid version 2 flow');
  const directory = join(root, 'run');
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'flow.json'), JSON.stringify(flow, null, 2));
  return { directory, flow };
}

test('the insert dialog picks an element assertion from the live window', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cuekeeper-assert-insert-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { directory, flow } = await recording(root);
  const anchor = flow.steps.at(-1);
  let pickedScope;
  const cancellation = new AbortController();
  const started = await startWorkbench({
    directory, port: 0, library: join(root, 'library'),
    allowLive: false, allowShell: false, signal: cancellation.signal,
    pickWindow: async scope => {
      pickedScope = scope;
      return {
        windowId: 'w-5', windowTitle: 'QA Draft',
        candidates: [{
          ref: '@fake:e1', interactive: true, role: 'textfield',
          bounds: { x: 10, y: 20, width: 300, height: 24 },
          locator: { kind: 'element', role: 'textfield', name: '正文', path: ['window', 'textfield'] },
        }],
      };
    },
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

  const document = installWorkbenchPage();
  await import(`../workbench/app.js?assert-insert=${Date.now()}`);
  await new Promise(resolve => setTimeout(resolve, 30));

  buttonByText(document, '插入步骤').click();
  await tick();
  const modal = dialog(document);
  const kind = modal.querySelectorAll('select')[0];
  kind.value = 'assert';
  kind.onchange?.();

  // Element is offered next to window and the system checks. Choosing it keeps
  // the window fields: they are the scope the assertion will be written with.
  const targetKind = modal.querySelectorAll('select')
    .find(node => [...node.options].some(option => option.value === 'element'));
  assert.ok(targetKind, 'an inserted assertion offers element targets');
  targetKind.value = 'element';
  targetKind.onchange?.();
  const app = [...modal.querySelectorAll('input')]
    .find(node => node.value === anchor.scope.app);
  assert.ok(app && app.disabled === false, 'the anchor window scope stays editable');

  buttonByText(modal, '从窗口拾取').click();
  await waitFor(() => picker(document).open, 'the pick dialog opens');
  // The dialog first shows a loading line; the candidate list replaces it once
  // the read-only snapshot arrives.
  await waitFor(() => picker(document).querySelectorAll('select').length === 1,
    'the pick dialog lists the window controls');
  assert.deepEqual(pickedScope, anchor.scope, 'the pick names the window about to be written');
  const pickModal = picker(document);
  const chooser = pickModal.querySelectorAll('select')[0];
  assert.equal(chooser.options.length, 1);
  chooser.value = '0';
  await submit(pickModal);
  assert.equal(pickModal.open, false, 'the pick dialog closes after choosing');

  // The pick fills the locator fields; the operator adds the expectation.
  const role = [...modal.querySelectorAll('input')]
    .find(node => node.getAttribute('placeholder') === '例如 textfield');
  assert.equal(role.value, 'textfield');
  const property = modal.querySelectorAll('select')
    .find(node => [...node.options].some(option => option.value === 'text'));
  property.value = 'text';
  property.onchange?.();
  const expected = [...modal.querySelectorAll('label')]
    .find(node => node.textContent.startsWith('预期内容'))?.querySelector('input');
  assert.ok(expected, 'the text expectation field is visible');
  expected.value = 'hello';

  await submit(modal);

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

  const inserted = (await readState()).v2.flow.steps.at(-1);
  assert.equal(inserted.kind, 'assert');
  assert.deepEqual(inserted.scope, anchor.scope);
  assert.deepEqual(inserted.check, {
    target: { kind: 'element', role: 'textfield', name: '正文', path: ['window', 'textfield'] },
    expect: { property: 'text', 'equals': 'hello' },
  });
  assert.equal(dialog(document).open, false, 'the insert dialog closes after saving');
});
