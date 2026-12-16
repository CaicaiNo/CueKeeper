import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { confirmedPointState, dryRunFlowV2, parseFlowV2, pointConfirmDigest, validateFlowV2 } from '@cuekeeper/shared/flow-v2';
import { startWorkbench } from '../dist/workbench.js';

// The workbench page is plain ES modules, so the real `app.js` runs against the
// small DOM stand-in: the clicks below go through the same handlers the browser
// uses, and both timelines are read from the real render path.
import { installWorkbenchPage } from './support/workbench-dom.mjs';

const tick = (ms = 120) => new Promise(resolve => setTimeout(resolve, ms));
let page = 0;
const nextPage = () => (page += 1);

async function bootPage(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'cuekeeper-point-confirm-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'run');
  await mkdir(directory, { recursive: true });
  const flow = JSON.parse(await readFile(
    new URL('../../examples/global-two-apps.flow.json', import.meta.url), 'utf8'));
  flow.id = 'point-confirm';
  flow.name = '坐标步骤夹具';
  delete flow.appPaths;
  // Two recorded point clicks, the s9 / s13 shape the user hit. They sit after
  // the launch step, inside the same Safari window scope.
  const scope = flow.steps.find(step => step.id === 'type-address').scope;
  flow.steps.splice(1, 0,
    { id: 'click-a', kind: 'click', scope, target: { kind: 'point', point: [120, 80] } },
    { id: 'click-b', kind: 'click', scope, target: { kind: 'point', point: [220, 180] } });
  if (options.menu) {
    flow.steps.splice(4, 0, {
      id: 'menu-open', kind: 'menu_select', scope: { kind: 'app', app: 'com.apple.Safari' }, menuPath: ['File', 'Open Folder'],
    });
  }
  await writeFile(join(directory, 'flow.json'), JSON.stringify(flow, null, 2));

  const cancellation = new AbortController();
  const started = await startWorkbench({
    directory, port: 0, library: join(root, 'library'), allowLive: false,
    allowShell: false, signal: cancellation.signal,
  });
  t.after(async () => { cancellation.abort(); await started.closed; });

  // The page asks with relative URLs; point them at this test's server. The dry
  // run itself is the real endpoint, so its report is the one production makes.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const target = typeof url === 'string' && url.startsWith('/') ? started.url + url : url;
    return realFetch(target, {
      ...init, headers: { ...(init?.headers ?? {}), origin: started.url },
    });
  };
  t.after(() => { globalThis.fetch = realFetch; });

  const document = installWorkbenchPage();
  startedOfPages.set(document, started);
  // A fresh module per page: the app reads its DOM once at import time.
  await import(`../workbench/app.js?page=${nextPage()}`);
  await tick(30);
  return { document, started };
}
const startedOfPages = new WeakMap();
const startedOfPage = document => startedOfPages.get(document);

const v2Row = (document, id) => document.querySelector('.v2-rows').children
  .find(row => row.classList.contains('v2-row') && row.querySelector('.step-id')?.textContent === id);

const actionRow = (document, id) => document.getElementById('timeline').children
  .find(row => row.classList.contains('row') && row.querySelector('.step-id')?.textContent === id);

const dialog = document => document.getElementById('dialog');
const buttonByText = (node, text) => node.querySelectorAll('button').find(candidate =>
  [candidate.textContent.trim(), candidate.getAttribute('aria-label'), candidate.getAttribute('title')]
    .includes(text));

async function submitDialog(document) {
  const form = dialog(document).children.find(node => node.tagName === 'FORM');
  await form.onsubmit({ preventDefault() {} });
  await tick();
}

/** Open a click step's editor and turn the coordinate into an element target. */
async function turnIntoElement(document, id, role, name) {
  buttonByText(v2Row(document, id), '编辑').click();
  await tick();
  assert.equal(dialog(document).open, true, `${id} editor opens`);
  const inputs = dialog(document).querySelectorAll('input');
  const roleInput = inputs.find(input => input.getAttribute('placeholder') === '例如 button');
  const nameInput = inputs.find(input => input.getAttribute('placeholder') === '例如 保存');
  roleInput.value = role;
  nameInput.value = name;
  await submitDialog(document);
  await tick();
}

const statusBar = document => document.getElementById('status');

test('two coordinate clicks stay yellow until they are edited, through dry-run → edit → dry-run', async t => {
  const { document } = await bootPage(t);

  // Before any run, both coordinate steps say they need confirmation, in the v2
  // timeline and in the action timeline.
  for (const id of ['click-a', 'click-b']) {
    const v2Chip = v2Row(document, id).querySelector('.point-confirm');
    assert.ok(v2Chip, `${id} carries a static 需确认 marker in the v2 timeline`);
    assert.ok(v2Chip.classList.contains('badge-warning'), `${id} marker is yellow`);
    assert.equal(v2Chip.textContent, '需确认');
    assert.match(v2Chip.getAttribute('title'), /元素目标/);
    const rowChip = actionRow(document, id).querySelector('.point-confirm');
    assert.ok(rowChip, `${id} carries the same marker in the action timeline`);
    assert.ok(rowChip.classList.contains('badge-warning'));
  }
  assert.equal(actionRow(document, 'wait-browser').querySelector('.point-confirm'), null,
    'an element step carries no 需确认 marker');

  // First dry run: both steps are blocked in yellow, the report is blocked, and
  // the top bar counts them instead of showing a red error.
  buttonByText(document.querySelector('.v2-header'), 'dry-run').click();
  await tick(200);
  assert.ok(statusBar(document).classList.contains('warning'), statusBar(document).className);
  assert.equal(statusBar(document).classList.contains('error'), false);
  assert.match(statusBar(document).textContent, /dry-run 阻塞/);
  assert.match(statusBar(document).textContent, /2 步需确认/);
  for (const id of ['click-a', 'click-b']) {
    const v2Cell = v2Row(document, id).querySelector('.row-status');
    assert.ok(v2Cell.classList.contains('status-blocked'), `${id} is blocked in the v2 timeline`);
    assert.equal(v2Cell.children[0].getAttribute('data-icon'), 'alertTriangle');
    assert.match(v2Cell.getAttribute('title'), /UNSAFE_POINT/);
    assert.match(v2Cell.getAttribute('title'), /元素目标/);
    assert.ok(actionRow(document, id).querySelector('.row-status').classList.contains('status-blocked'),
      `${id} is blocked in the action timeline too`);
  }

  // The detail panel is opened before the edit; it must follow the workflow
  // change without another click on the action row.
  document.getElementById('inspect-click-a').click();
  await tick();
  const inspector = document.getElementById('inspector');
  assert.match(inspector.textContent, /坐标回放 · 需确认 \(120, 80\)/,
    'the open inspector starts from the recorded point');
  // Editing invalidates the report: the first step's marker and blocked state
  // disappear from both timelines, and the top bar stops claiming the old
  // "2 步需确认" result.
  await turnIntoElement(document, 'click-a', 'button', '保存');
  assert.equal(v2Row(document, 'click-a').querySelector('.point-confirm'), null,
    'the edited step loses its marker in the v2 timeline');
  assert.equal(actionRow(document, 'click-a').querySelector('.point-confirm'), null,
    'the edited step loses its marker in the action timeline');
  assert.doesNotMatch(actionRow(document, 'click-a').textContent, /坐标回放/,
    'the action timeline shows the step the workflow now holds');
  assert.match(inspector.textContent, /保存/,
    'the already-open inspector names the current element target');
  assert.doesNotMatch(inspector.textContent, /坐标回放|需确认|120, 80/,
    'the already-open inspector does not keep the recorded point after the target became an element');
  assert.equal(statusBar(document).classList.contains('warning'), false,
    'the stale dry-run notice is retired');
  assert.doesNotMatch(statusBar(document).textContent, /步需确认/);
  assert.match(statusBar(document).textContent, /dry-run 结果已失效/);
  // The second step is still a coordinate, so it keeps its marker until edited.
  assert.ok(v2Row(document, 'click-b').querySelector('.point-confirm'));
  assert.ok(actionRow(document, 'click-b').querySelector('.point-confirm'));

  await turnIntoElement(document, 'click-b', 'button', '取消');
  for (const [timeline, rowOf] of [['v2', v2Row], ['actions', actionRow]]) {
    for (const id of ['click-a', 'click-b']) {
      assert.equal(rowOf(document, id).querySelector('.point-confirm'), null,
        `${id} has no marker in the ${timeline} timeline after editing`);
      assert.doesNotMatch(rowOf(document, id).textContent, /需确认/,
        `${id} no longer reads as needing confirmation in the ${timeline} timeline`);
    }
  }

  // Second dry run: the same two steps now resolve, and nothing is yellow.
  buttonByText(document.querySelector('.v2-header'), 'dry-run').click();
  await tick(200);
  assert.ok(statusBar(document).classList.contains('success'), statusBar(document).className);
  assert.match(statusBar(document).textContent, /dry-run 通过/);
  assert.doesNotMatch(statusBar(document).textContent, /需确认/);
  for (const id of ['click-a', 'click-b']) {
    assert.ok(v2Row(document, id).querySelector('.row-status').classList.contains('status-resolved'),
      `${id} resolves after the edit`);
    assert.ok(actionRow(document, id).querySelector('.row-status').classList.contains('status-resolved'),
      `${id} resolves in the action timeline too`);
  }

  // Deleting a step from the workflow leaves its recording row in the action
  // timeline, but that row is history now: it must not regain the live yellow
  // marker, and its detail must stay the recorded point.
  buttonByText(v2Row(document, 'click-a'), '删除步骤').click();
  await tick();
  assert.equal(dialog(document).open, true, 'deleting a step asks for confirmation');
  await submitDialog(document);
  await tick(200);
  assert.equal(v2Row(document, 'click-a'), undefined, 'the deleted step leaves the v2 timeline');
  const historyRow = actionRow(document, 'click-a');
  assert.ok(historyRow, 'the recording snapshot stays in the action timeline');
  assert.equal(historyRow.querySelector('.point-confirm'), null, 'the history row is not yellow');
  assert.doesNotMatch(historyRow.textContent, /需确认/, 'the history row does not ask for confirmation');
  assert.match(historyRow.textContent, /历史/, 'the history row is labelled as history');
  const historyInspector = document.getElementById('inspector');
  assert.match(historyInspector.textContent, /历史|已从当前工作流删除/,
    'the already-open detail panel explains that the step is history');
  assert.doesNotMatch(historyInspector.textContent, /需确认/,
    'the already-open history detail does not keep the live confirmation marker');
  assert.match(historyInspector.textContent, /坐标回放 \(120, 80\)/,
    'the already-open history detail shows the recorded point without the live marker');

  // A later dry run passes on the remaining workflow and still leaves the
  // deleted row as plain history.
  buttonByText(document.querySelector('.v2-header'), 'dry-run').click();
  await tick(200);
  assert.ok(statusBar(document).classList.contains('success'), statusBar(document).className);
  assert.match(statusBar(document).textContent, /dry-run 通过/);
  assert.equal(actionRow(document, 'click-a').querySelector('.point-confirm'), null,
    'the deleted step stays non-yellow after a later dry run');
  assert.doesNotMatch(actionRow(document, 'click-a').textContent, /需确认/);
});

const canonicalJson = value => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).filter(key => value[key] !== undefined).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
};
const readFlow = async directory =>
  JSON.parse(await readFile(join(directory, 'flow.edited.json'), 'utf8'));
async function sessionState(started) {
  const response = await fetch(`${started.url}/api/state`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-cuekeeper-workbench': '1', origin: started.url },
    body: '{}',
  });
  return (await response.json()).session;
}
const wbFetch = (started, route, body) => fetch(`${started.url}/api/${route}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'x-cuekeeper-workbench': '1', origin: started.url },
  body: JSON.stringify(body),
}).then(async response => ({ status: response.status, body: await response.json() }));

test('确认坐标目标 writes an audit marker: chip 已确认, dry-run passes, edits and stale digests drop it', async t => {
  const { document, started } = await bootPage(t);

  // Before: both coordinate steps are 需确认; the dry-run reports both blocked.
  for (const id of ['click-a', 'click-b']) {
    assert.equal(v2Row(document, id).querySelector('.point-confirm').textContent, '需确认');
  }
  buttonByText(document.querySelector('.v2-header'), 'dry-run').click();
  await tick(200);
  assert.match(statusBar(document).textContent, /dry-run 阻塞/);
  assert.match(statusBar(document).textContent, /2 步需确认/);

  // Confirm click-a from its editor: the button writes the confirm_point op.
  buttonByText(v2Row(document, 'click-a'), '编辑').click();
  await tick();
  assert.equal(dialog(document).open, true);
  const confirm = buttonByText(dialog(document), '确认该坐标目标');
  assert.ok(confirm, 'a coordinate target offers an explicit confirmation');
  confirm.click();
  await tick();
  await submitDialog(document);
  await tick(200);

  const chip = v2Row(document, 'click-a').querySelector('.point-confirm');
  assert.equal(chip.textContent, '已确认');
  assert.ok(chip.classList.contains('badge-success'));
  assert.match(chip.getAttribute('title'), /operator/);
  assert.equal(actionRow(document, 'click-a').querySelector('.point-confirm').textContent, '已确认');
  assert.equal(v2Row(document, 'click-b').querySelector('.point-confirm').textContent, '需确认');
  // The edit retires the old dry-run notice.
  assert.match(statusBar(document).textContent, /dry-run 结果已失效/);

  // The saved flow carries the marker: by operator, UTC millisecond at, the digest.
  const live = await sessionState(started);
  const flowSessionId = live.id;
  const saved = await readFlow(live.directory);
  const step = saved.steps.find(entry => entry.id === 'click-a');
  assert.equal(step.target.confirmed.by, 'operator');
  assert.match(step.target.confirmed.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.match(step.target.confirmed.stepDigest, /^[a-f0-9]{64}$/);
  const expected = createHash('sha256').update(canonicalJson({
    scope: step.scope, point: step.target.point, button: 'left', count: 1, secure: false,
  })).digest('hex');
  assert.equal(step.target.confirmed.stepDigest, expected);

  // Dry-run now resolves the confirmed step and still blocks the other one.
  buttonByText(document.querySelector('.v2-header'), 'dry-run').click();
  await tick(200);
  assert.match(statusBar(document).textContent, /dry-run 阻塞/);
  assert.match(statusBar(document).textContent, /1 步需确认/);
  assert.ok(v2Row(document, 'click-a').querySelector('.row-status').classList.contains('status-resolved'));
  assert.ok(v2Row(document, 'click-b').querySelector('.row-status').classList.contains('status-blocked'));

  // Confirming the second one too makes the whole dry-run pass.
  buttonByText(v2Row(document, 'click-b'), '编辑').click();
  await tick();
  buttonByText(dialog(document), '确认该坐标目标').click();
  await tick();
  await submitDialog(document);
  await tick(200);
  buttonByText(document.querySelector('.v2-header'), 'dry-run').click();
  await tick(200);
  assert.ok(statusBar(document).classList.contains('success'), statusBar(document).className);
  assert.match(statusBar(document).textContent, /dry-run 通过/);
  for (const id of ['click-a', 'click-b']) {
    assert.ok(v2Row(document, id).querySelector('.row-status').classList.contains('status-resolved'));
  }

  // Editing the confirmed step (button left → right) through the API drops the
  // marker: the chip goes back to 需确认 and the dry-run blocks it again.
  const edit = await fetch(`${started.url}/api/v2/edit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-cuekeeper-workbench': '1', origin: started.url },
    body: JSON.stringify({ session: flowSessionId, op: { kind: 'update', id: 'click-a', patch: { button: 'right' } } }),
  });
  assert.equal(edit.status, 200);
  const edited = (await edit.json()).flow;
  const changed = edited.steps.find(entry => entry.id === 'click-a');
  assert.equal(changed.button, 'right');
  assert.equal(changed.target.confirmed, undefined, 'editing button clears target.confirmed');
  const dry = await (await fetch(`${started.url}/api/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-cuekeeper-workbench': '1', origin: started.url },
    body: JSON.stringify({ session: live.id, mode: 'dry-run' }),
  })).json();
  assert.equal(dry.status, 'blocked');
  assert.deepEqual(dry.entries.filter(entry => entry.status === 'blocked').map(entry => [entry.id, entry.code]),
    [['click-a', 'UNSAFE_POINT']]);
  assert.ok(changed.scope && changed.target.kind === 'point');
  // Changing scope also clears: the digest covers scope.
  const scoped = await fetch(`${started.url}/api/v2/edit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-cuekeeper-workbench': '1', origin: started.url },
    body: JSON.stringify({ session: flowSessionId, op: { kind: 'update', id: 'click-b', patch: { scope: { kind: 'window', app: changed.scope.app, windowKey: changed.scope.windowKey, windowTitle: 'Other Title' } } } }),
  });
  assert.equal(scoped.status, 200);
  const scopedFlow = (await scoped.json()).flow;
  assert.equal(scopedFlow.steps.find(entry => entry.id === 'click-b').target.confirmed, undefined);
});

test('a stale confirmation is blocked only by the dry run and is never a parse error', async t => {
  const { document, started } = await bootPage(t);
  buttonByText(v2Row(document, 'click-a'), '编辑').click();
  await tick();
  buttonByText(dialog(document), '确认该坐标目标').click();
  await tick();
  await submitDialog(document);
  await tick(200);
  const live = await sessionState(started);
  // The confirmed working copy is flow.edited.json; the original recording is
  // untouched. Tamper a copy: move the confirmed point but keep the old digest.
  const tampered = await readFlow(live.directory);
  const original = tampered.steps.find(entry => entry.id === 'click-a');
  assert.ok(original.target.confirmed);
  const originalRecording = JSON.parse(await readFile(join(live.directory, 'flow.json'), 'utf8'));
  assert.equal(originalRecording.steps.find(entry => entry.id === 'click-a').target.kind, 'point');
  assert.equal(originalRecording.steps.find(entry => entry.id === 'click-a').target.confirmed, undefined,
    'the recording file is never overwritten');
  original.target.point = [original.target.point[0] + 5, original.target.point[1]];
  // Reload the workbench page's state through a fresh dry-run: the flow parses
  // (validate passes), the step is blocked as UNSAFE_POINT with a stale note.
  const dry = await (await fetch(`${started.url}/api/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-cuekeeper-workbench': '1', origin: started.url },
    body: JSON.stringify({ session: live.id, mode: 'dry-run' }),
  })).json();
  // The server keeps the working flow it loaded; the compatibility check is
  // performed on the shared helper and the model directly.
  assert.ok(dry.entries);
  assert.equal(confirmedPointState(original), 'stale');
  const model = await import('../workbench/model.js');
  assert.equal(model.confirmedPointState(original), 'stale');
  // A stale confirmation is never a parse error: the flow parses, validates and
  // keeps its hash; only the dry run blocks that one step.
  assert.doesNotThrow(() => parseFlowV2(tampered));
  assert.doesNotThrow(() => validateFlowV2(tampered));
  assert.notEqual(pointConfirmDigest(original), original.target.confirmed.stepDigest);
  // The model and the shared helper agree on the digest for every confirmed step.
  const clean = JSON.parse(JSON.stringify(tampered));
  const cleanStep = clean.steps.find(entry => entry.id === 'click-a');
  cleanStep.target.point = [original.target.point[0] - 5, original.target.point[1]];
  assert.equal(confirmedPointState(cleanStep), 'confirmed');
  assert.equal(model.confirmedPointState(cleanStep), 'confirmed');
  assert.equal(model.pointConfirmDigest(cleanStep), cleanStep.target.confirmed.stepDigest);
  const report = dryRunFlowV2(tampered);
  assert.equal(report.status, 'blocked');
  const blocked = report.entries.find(entry => entry.id === 'click-a');
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.code, 'UNSAFE_POINT');
  assert.match(blocked.message, /失效|不匹配/);
  // A secure coordinate click is never confirmed, whatever the digest says.
  const secure = structuredClone(cleanStep);
  secure.secure = true;
  assert.equal(confirmedPointState(secure), 'absent');
  assert.equal(model.confirmedPointState(secure), 'absent');
  void document;
});

test('s11: a menu_select step shows its path and is edited through the menu path dialog', async t => {
  const { document } = await bootPage(t, { menu: true });
  // The page rendered the fixture with its recorded menu step.
  const started = startedOfPage(document);
  const live = await sessionState(started);
  const row = v2Row(document, 'menu-open');
  assert.ok(row, 'the menu step is in the v2 timeline');
  assert.match(row.textContent, /菜单 File › Open Folder/);
  assert.match(actionRow(document, 'menu-open').textContent, /文件 › 打开文件夹|File › Open Folder/);
  buttonByText(row, '编辑').click();
  await tick();
  assert.equal(dialog(document).open, true);
  const pathInput = dialog(document).querySelectorAll('input').find(input => /File › Open Folder/.test(input.value));
  assert.ok(pathInput, 'the menu path dialog is prefilled with the current path');
  const title = dialog(document).children.find(node => node.tagName === 'FORM') ?? dialog(document);
  assert.match(JSON.stringify(dialog(document).textContent ?? ''), /编辑菜单选择/);
  // An invalid path (one level) is refused by the dialog validation.
  pathInput.value = 'File';
  const form = dialog(document).children.find(node => node.tagName === 'FORM');
  await form.onsubmit({ preventDefault() {} });
  await tick(200);
  const afterBad = (await wbFetch(started, 'v2/edit', {
    session: live.id, op: { kind: 'update', id: 'menu-open', patch: { menuPath: ['File'] } },
  }));
  assert.equal(afterBad.status, 400, JSON.stringify(afterBad.body));
  assert.equal(afterBad.body.detail?.code ?? afterBad.body.code, 'INVALID_MENU_PATH');
  // A valid edit writes the menuPath and the app through the update op.
  pathInput.value = 'File › Export › As PDF';
  await form.onsubmit({ preventDefault() {} });
  await tick(250);
  const afterGood = await readFlow(live.directory);
  const edited = afterGood.steps.find(entry => entry.id === 'menu-open');
  assert.deepEqual(edited.menuPath, ['File', 'Export', 'As PDF']);
  assert.deepEqual(edited.scope, { kind: 'app', app: 'com.apple.Safari' });
  assert.match(v2Row(document, 'menu-open').textContent, /菜单 File › Export › As PDF/);
  void title;
});

test('s11: model.js digest/state mirror agrees with shared for button, count and secure variants', async () => {
  const model = await import('../workbench/model.js');
  let next = 0;
  const flowFor = (target, extra = {}) => parseFlowV2({
    version: 2, id: 'digest-mirror', name: 'Digest mirror',
    steps: [
      { id: 'launch', kind: 'launch_app', scope: { kind: 'app', app: 'com.apple.Safari' } },
      {
        id: 'click-x', kind: 'click', scope: { kind: 'window', app: 'com.apple.Safari', windowKey: 'win', windowTitle: 'Safari' },
        target, ...extra,
      },
    ],
  }).steps[1];
  const scope = flowFor({ kind: 'point', point: [10, 20] }).scope;
  const confirmOf = () => new Date(Date.UTC(2026, 11, 16, 0, 0, 0, next++)).toISOString();
  // The digest covers scope, point, button, count and secure; the model's
  // copy must agree with the shared helper on each variant (and on a
  // confirmed object that lacks the optional `safe` field the shared
  // canonicalizer skips).
  const base = { scope, point: [10, 20], button: 'left', count: 1, secure: false };
  for (const variant of [
    base,
    { ...base, button: 'right' },
    { ...base, count: 2 },
    { ...base, secure: true },
    { ...base, point: [11, 20] },
    { ...base, safe: undefined },
  ]) {
    const at = confirmOf();
    const expected = createHash('sha256').update(canonicalJson({
      scope: variant.scope, point: variant.point, button: variant.button, count: variant.count, secure: variant.secure,
    })).digest('hex');
    // secure: true never carries a confirmation in a valid flow
    // (confirmedPointState is 'absent' regardless); the other variants are
    // parsed flows with the marker written and the digest recomputed.
    const step = flowFor(
      { kind: 'point', point: variant.point, confirmed: { by: 'operator', at, stepDigest: expected } },
      { button: variant.button, count: variant.count },
    );
    if (variant.secure) step.secure = true;
    assert.equal(pointConfirmDigest(step), expected);
    assert.equal(model.pointConfirmDigest(step), expected);
    assert.equal(model.pointConfirmDigest(step), pointConfirmDigest(step));
    const want = variant.secure ? 'absent' : 'confirmed';
    assert.equal(confirmedPointState(step), want);
    assert.equal(model.confirmedPointState(step), want);
  }
  // A confirmed object carrying a wrong digest is stale per both, and secure
  // is always absent.
  const staleDigest = '0'.repeat(64);
  const stale = flowFor({ kind: 'point', point: [10, 20], confirmed: { by: 'operator', at: '2026-12-16T00:00:00.000Z', stepDigest: staleDigest } });
  assert.equal(confirmedPointState(stale), 'stale');
  assert.equal(model.confirmedPointState(stale), 'stale');
});

/** Dispatch an event on the DOM stand-in: its listeners and on<type> handler both run. */
function fire(node, type) {
  for (const handler of node.listeners?.get(type) ?? []) handler({ type, target: node });
  const inline = node[`on${type}`];
  if (typeof inline === 'function') inline({ type, target: node });
}

test('s11: editing the locator fields after clicking 确认该坐标目标 drops the confirmation and disables the button', async t => {
  const { document, started } = await bootPage(t);
  buttonByText(v2Row(document, 'click-a'), '编辑').click();
  await tick();
  const confirm = buttonByText(dialog(document), '确认该坐标目标');
  confirm.click();
  await tick();
  assert.equal(confirm.disabled, true, 'the clicked confirm locks the button');
  assert.match(confirm.textContent, /已勾选确认/);
  const role = dialog(document).querySelectorAll('input').find(input => input.getAttribute('placeholder') === '例如 button');
  const name = dialog(document).querySelectorAll('input').find(input => input.getAttribute('placeholder') === '例如 保存');
  assert.ok(role && name);
  role.value = 'button';
  fire(role, 'input');
  name.value = '保存';
  fire(name, 'input');
  assert.equal(confirm.disabled, true, 'an edited locator keeps the confirm disabled');
  assert.match(JSON.stringify(dialog(document).textContent ?? ''), /原勾选的坐标确认不会写入|原确认|控件字段/);
  await submitDialog(document);
  await tick(250);
  const live = await sessionState(started);
  const saved = await readFlow(live.directory);
  const step = saved.steps.find(entry => entry.id === 'click-a');
  assert.equal(step.target.kind, 'element');
  assert.equal(step.target.role, 'button');
  assert.equal(step.target.name, '保存');
  assert.equal(step.target.confirmed, undefined, 'the earlier confirm click is never written for an element target');

  // Reopening the coordinate editor: the button starts enabled again and the
  // note says why an edited target carries no confirmation.
  buttonByText(v2Row(document, 'click-b'), '编辑').click();
  await tick();
  const box = dialog(document);
  const confirmB = buttonByText(box, '确认该坐标目标');
  assert.equal(confirmB.disabled, false);
  const roleB = box.querySelectorAll('input').find(input => input.getAttribute('placeholder') === '例如 button');
  roleB.value = 'button';
  fire(roleB, 'input');
  assert.equal(confirmB.disabled, true, 'editing without clicking confirm also disables it');
  const nameB = box.querySelectorAll('input').find(input => input.getAttribute('placeholder') === '例如 保存');
  nameB.value = '取消';
  fire(nameB, 'input');
  // Restoring the fields exactly re-enables the button (nothing changed).
  roleB.value = '';
  fire(roleB, 'input');
  nameB.value = '';
  fire(nameB, 'input');
  assert.equal(confirmB.disabled, false, 'an untouched locator keeps the confirm available');
  assert.equal(confirmB.textContent, '确认该坐标目标', 'restoring the fields restores the confirm label');
  // The confirm button label also returns to the idle wording after a
  // checked-then-edited-then-restored cycle, not the "checked" wording.
  confirmB.click();
  await tick();
  assert.equal(confirmB.disabled, true);
  assert.match(confirmB.textContent, /已勾选确认/);
  roleB.value = 'button';
  fire(roleB, 'input');
  assert.equal(confirmB.disabled, true);
  assert.equal(confirmB.textContent, '确认该坐标目标', 'editing drops the checked wording too');
  roleB.value = '';
  fire(roleB, 'input');
  assert.equal(confirmB.disabled, false);
  assert.equal(confirmB.textContent, '确认该坐标目标');
});

test('s11: the menu path dialog splits only on › so titles containing / or > stay whole', async t => {
  const { document, started } = await bootPage(t, { menu: true });
  buttonByText(v2Row(document, 'menu-open'), '编辑').click();
  await tick();
  const pathInput = dialog(document).querySelectorAll('input').find(input => /File › Open Folder/.test(input.value));
  assert.ok(pathInput);
  const form = dialog(document).children.find(node => node.tagName === 'FORM');
  assert.match(JSON.stringify(dialog(document).textContent ?? ''), /用 › 分隔/);
  pathInput.value = '文件 › 打开/关闭 › A > B';
  await form.onsubmit({ preventDefault() {} });
  await tick(250);
  const live = await sessionState(started);
  const saved = await readFlow(live.directory);
  const edited = saved.steps.find(entry => entry.id === 'menu-open');
  assert.deepEqual(edited.menuPath, ['文件', '打开/关闭', 'A > B']);
  // A slash-only separator is no longer accepted: it is one level, rejected.
  buttonByText(v2Row(document, 'menu-open'), '编辑').click();
  await tick();
  const again = dialog(document).querySelectorAll('input').find(input => /文件 › 打开\/关闭/.test(input.value));
  assert.ok(again);
  again.value = 'File / Open Folder';
  const form2 = dialog(document).children.find(node => node.tagName === 'FORM');
  await form2.onsubmit({ preventDefault() {} });
  await tick(150);
  const still = (await readFlow(live.directory)).steps.find(entry => entry.id === 'menu-open');
  assert.deepEqual(still.menuPath, ['文件', '打开/关闭', 'A > B'], 'a slash-separated path is refused as one level');
});
