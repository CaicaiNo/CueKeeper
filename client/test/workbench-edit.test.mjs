import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { flowV2Check } from '@cuekeeper/shared/contracts-v2';
import { validateFlowV2 } from '@cuekeeper/shared/flow-v2';
import { diffFlowV2, loadEditableFlow } from '../dist/workbench-edit.js';

const examplePath = name => new URL(`../../examples/${name}.json`, import.meta.url);
const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');

async function fixture(t, name = 'global-two-apps.flow') {
  const root = await mkdtemp(join(tmpdir(), 'cuekeeper-workbench-edit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'flow.json');
  await copyFile(examplePath(name), path);
  return { root, path, editor: await loadEditableFlow(path) };
}

const step = (editor, id) => editor.flow.steps.find(entry => entry.id === id);

test('load keeps the recording bytes and hash and refuses v1', async t => {
  const { path, editor } = await fixture(t);
  const raw = await readFile(path);
  assert.equal(editor.source.text, raw.toString('utf8'));
  assert.equal(editor.source.sha256, sha256(raw));
  assert.equal(editor.source.flowSha256.length, 64);
  assert.equal(editor.flow.version, 2);
  assert.equal(editor.flow.steps.length, 8);
  assert.equal(editor.diff().changed, false);

  const v1 = new URL('../../examples/textedit.flow.json', import.meta.url).pathname;
  await assert.rejects(loadEditableFlow(v1), error => {
    assert.equal(error.code, 'UNSUPPORTED_FLOW_VERSION');
    return true;
  });
});

test('target edits cover element fields and require a point to become an element', async t => {
  const { editor } = await fixture(t);
  editor.updateStep('type-address', {
    target: { kind: 'element', role: 'textfield', name: 'Address field', index: 2 },
  });
  assert.deepEqual(step(editor, 'type-address').target, {
    kind: 'element', role: 'textfield', name: 'Address field', index: 2,
  });

  editor.setTarget('type-address', {
    kind: 'point', x: 320, y: 180,
    element: { role: 'textfield', name: 'Address and search', path: ['toolbar', 'textfield'] },
  });
  assert.deepEqual(step(editor, 'type-address').target, {
    kind: 'element', role: 'textfield', name: 'Address and search', path: ['toolbar', 'textfield'],
  });

  const before = editor.flow;
  assert.throws(
    () => editor.setTarget('type-address', { kind: 'point', x: 10, y: 10 }),
    error => {
      assert.equal(error.code, 'POINT_TARGET_UNRESOLVED');
      assert.equal(error.stepId, 'type-address');
      return true;
    },
  );
  assert.deepEqual(editor.flow, before, 'a refused edit leaves the document untouched');
  assert.ok(!JSON.stringify(editor.flow).includes('"x":320'));
});

test('retargeting a hover drops the point recorded on the old control', async t => {
  const { root } = await fixture(t);
  const path = join(root, 'hover.flow.json');
  await writeFile(path, JSON.stringify({
    version: 2, id: 'hover-point', name: 'Hover point',
    steps: [{
      id: 'hover-note', kind: 'hover',
      scope: { kind: 'window', app: 'com.apple.TextEdit', windowKey: 'notes', windowTitle: 'QA Notes' },
      target: { kind: 'element', role: 'group', name: 'canvas' },
      durationMs: 405, point: [820, 420],
    }],
  }));
  const editor = await loadEditableFlow(path);
  assert.deepEqual(step(editor, 'hover-note').point, [820, 420]);

  // Editing the dwell keeps the point: the control under it did not change.
  editor.updateStep('hover-note', { durationMs: 600 });
  assert.deepEqual(step(editor, 'hover-note').point, [820, 420]);

  // A new target no longer proves that point still hits the intended control,
  // so replay has to use the new target's own centre instead.
  editor.updateStep('hover-note', { target: { kind: 'element', role: 'group', name: '工作台' } });
  assert.equal('point' in step(editor, 'hover-note'), false);
  assert.equal(step(editor, 'hover-note').durationMs, 600);
  assert.equal(editor.validate().ok, true);
});

test('input edits rename parameters and never store values', async t => {  const { editor } = await fixture(t);
  editor.updateStep('type-address', { input: 'addr' });
  assert.equal(step(editor, 'type-address').input, 'addr');
  assert.deepEqual(editor.flow.inputs, ['addr', 'note']);

  // A type step switches between literal text and a parameter; the old name is
  // pruned once nothing references it.
  editor.updateStep('type-note', { text: 'literal note' });
  assert.equal(step(editor, 'type-note').text, 'literal note');
  assert.equal(step(editor, 'type-note').input, undefined);
  assert.deepEqual(editor.flow.inputs, ['addr']);

  assert.throws(() => editor.updateStep('type-note', { input: '1bad' }), error => {
    assert.equal(error.code, 'INVALID_INPUT_NAME');
    assert.equal(error.stepId, 'type-note');
    return true;
  });
  assert.throws(
    () => editor.updateStep('type-note', { value: 'do not persist' }),
    error => error.code === 'UNKNOWN_FIELD',
  );
  assert.ok(!JSON.stringify(editor.flow).includes('do not persist'));
  assert.equal(editor.validate().ok, true);
});

test('a changed scope app rebuilds the window key and cannot reuse another app key', async t => {
  const { editor } = await fixture(t);
  const original = step(editor, 'type-address').scope;
  assert.deepEqual(original, {
    kind: 'window', app: 'com.apple.Safari', windowKey: 'browser', windowTitle: 'Cuekeeper 测试页',
  });

  editor.setScope('type-address', {
    kind: 'window', app: 'com.apple.TextEdit', windowTitle: 'Notes',
  });
  const changed = step(editor, 'type-address').scope;
  assert.equal(changed.app, 'com.apple.TextEdit');
  assert.equal(changed.windowTitle, 'Notes');
  assert.notEqual(changed.windowKey, 'browser');
  assert.equal(changed.windowKey, 'textedit');
  assert.equal(step(editor, 'wait-browser').scope.windowKey, 'browser');

  // A title-only edit keeps the stable key.
  editor.setScope('type-address', { kind: 'window', windowTitle: 'Renamed Notes' });
  assert.equal(step(editor, 'type-address').scope.windowKey, 'textedit');

  assert.throws(
    () => editor.setScope('wait-browser', { kind: 'window', app: 'com.apple.TextEdit' }),
    error => {
      assert.equal(error.code, 'SCOPE_TITLE_REQUIRED');
      assert.equal(error.stepId, 'wait-browser');
      return true;
    },
  );
  assert.throws(
    () => editor.setScope('wait-browser', { kind: 'window', app: 'not a bundle id', windowTitle: 'x' }),
    error => error.code === 'INVALID_APP',
  );
  assert.throws(
    () => editor.setScope('wait-browser', {
      kind: 'window', app: 'com.apple.TextEdit', windowKey: 'browser', windowTitle: 'Notes',
    }),
    error => {
      assert.equal(error.code, 'WINDOW_KEY_CONFLICT');
      assert.equal(error.stepId, 'wait-browser');
      return true;
    },
  );
  // A surface cannot host a click step: the step schema rejects the scope.
  assert.throws(
    () => editor.setScope('type-address', { kind: 'surface', surface: 'dock' }),
    error => {
      assert.equal(error.code, 'INVALID_STEP_SCHEMA');
      assert.equal(error.stepId, 'type-address');
      return true;
    },
  );
  assert.equal(editor.validate().ok, true);
});

test('insert wait, add an assertion after a step, and reject bad inserts', async t => {
  const { editor } = await fixture(t);
  const scope = step(editor, 'wait-browser').scope;

  editor.insertStep(1, {
    id: 'settle', kind: 'wait', scope,
    check: { kind: 'window_exists', equals: true }, timeoutMs: 2000,
  });
  assert.deepEqual(editor.flow.steps.map(entry => entry.id).slice(0, 3), [
    'launch-browser', 'settle', 'wait-browser',
  ]);

  editor.addAssert('type-note', {
    target: { kind: 'element', role: 'textfield' },
    expect: { property: 'exists', equals: true },
  });
  const created = editor.flow.steps.find(entry => entry.kind === 'assert' && entry.id !== 'assert-editor');
  assert.ok(created);
  assert.equal(created.id, 'assert-1');
  assert.deepEqual(created.scope, step(editor, 'type-note').scope);
  const noteIndex = editor.flow.steps.findIndex(entry => entry.id === 'type-note');
  assert.equal(editor.flow.steps[noteIndex + 1].id, 'assert-1');
  assert.equal(editor.validate().ok, true);

  assert.throws(() => editor.insertStep(0, { id: 'wait-browser', kind: 'key', scope, key: 'tab' }), error => {
    assert.equal(error.code, 'DUPLICATE_STEP_ID');
    assert.equal(error.stepId, 'wait-browser');
    return true;
  });
  assert.throws(
    () => editor.insertStep(0, {
      id: 'scroll-1', kind: 'scroll', scope,
      target: { kind: 'element', role: 'scrollarea' }, deltaX: 0, deltaY: 10,
    }),
    error => error.code === 'STEP_KIND_NOT_INSERTABLE',
  );
  assert.throws(() => editor.insertStep(99, { id: 'x', kind: 'key', scope, key: 'tab' }), error => {
    assert.equal(error.code, 'BAD_INDEX');
    assert.equal(error.stepId, 'x');
    return true;
  });
});

test('a gap cannot anchor an assertion and is resolved in place before saving', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cuekeeper-workbench-gap-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'gap.json');
  await writeFile(path, JSON.stringify({
    version: 2, id: 'gap-flow', name: 'unresolved gap',
    steps: [{ id: 'g1', kind: 'gap', code: 'CAPTURE_GAP' }],
  }));
  const editor = await loadEditableFlow(path);
  assert.throws(
    () => editor.addAssert('g1', {
      target: { kind: 'window' }, expect: { property: 'exists', equals: true },
    }),
    error => {
      assert.equal(error.code, 'STEP_HAS_NO_SCOPE');
      assert.equal(error.stepId, 'g1');
      return true;
    },
  );
  const blocked = editor.validate();
  assert.equal(blocked.ok, false);
  assert.equal(blocked.errors[0].code, 'CAPTURE_GAP');
  assert.equal(blocked.errors[0].stepId, 'g1');
  // The editor still finds the step while the text carries its evidence code.
  assert.match(blocked.errors[0].message, /g1: CAPTURE_GAP/);

  editor.replaceStep('g1', {
    id: 'ignored', kind: 'wait',
    scope: { kind: 'app', app: 'com.apple.TextEdit' },
    check: { kind: 'app_running', equals: true }, timeoutMs: 5000,
  });
  assert.equal(editor.flow.steps[0].id, 'g1');
  assert.equal(editor.flow.steps[0].kind, 'wait');
  assert.equal(editor.validate().ok, true);
  await editor.saveRevision();
});

test('delete and move change order; the diff names steps and fields', async t => {
  const { editor } = await fixture(t);
  editor.updateStep('type-address', { target: { kind: 'element', role: 'textfield', name: 'Search' } });
  editor.deleteStep('assert-editor');
  editor.moveStep('launch-browser', 4);
  const diff = editor.diff();
  assert.deepEqual(diff.removed, [{ id: 'assert-editor', index: 7 }]);
  assert.deepEqual(diff.moved.find(move => move.id === 'launch-browser'), {
    id: 'launch-browser', from: 0, to: 4,
  });
  assert.deepEqual(diff.modified, [{ id: 'type-address', fields: ['target.name'] }]);
  assert.equal(diff.orderChanged, true);
  assert.equal(diff.changed, true);
  assert.equal(editor.validate().ok, true);

  const before = JSON.parse(await readFile(examplePath('global-two-apps.flow'), 'utf8'));
  const after = structuredClone(before);
  after.name = 'renamed';
  after.inputs = ['note'];
  assert.deepEqual(diffFlowV2(before, after).flowFields, ['inputs', 'name']);
});

test('deleting the last step of an app drops its unused pinned path', async t => {
  const { editor } = await fixture(t);
  for (const id of ['launch-browser', 'wait-browser', 'type-address', 'copy-address', 'paste-address']) {
    editor.deleteStep(id);
  }
  assert.equal(editor.flow.appPaths['com.apple.Safari'], undefined,
    'the deleted app no longer has a pinned path');
  assert.equal(editor.flow.appPaths['com.apple.TextEdit'], '/System/Applications/TextEdit.app');
  assert.equal(editor.validate().ok, true,
    'the remaining flow is semantically valid without the unused path');
});

test('saveRevision writes a new sibling file and leaves the recording byte-identical', async t => {
  const { root, path, editor } = await fixture(t);
  const rawBefore = await readFile(path);
  editor.updateStep('type-address', {
    target: { kind: 'element', role: 'textfield', name: 'Address field' },
  });
  editor.addAssert('type-address', {
    target: { kind: 'element', role: 'textfield', name: 'Address field' },
    expect: { property: 'value', equals: 'x' },
  });

  const saved = await editor.saveRevision();
  assert.match(saved.path, /flow\.edited-.+\.json$/);
  assert.equal(saved.flowSha256.length, 64);
  assert.ok(saved.diff.modified.some(change => change.id === 'type-address'));
  assert.deepEqual(await readFile(path), rawBefore, 'the recording is never rewritten');

  const written = JSON.parse(await readFile(saved.path, 'utf8'));
  assert.equal(flowV2Check.Check(written), true);
  validateFlowV2(written);
  assert.equal(written.steps.length, editor.stepCount);
  const reloaded = await loadEditableFlow(saved.path);
  assert.equal(reloaded.source.flowSha256, saved.flowSha256);
  assert.equal(reloaded.diff().changed, false);

  await editor.saveRevision();
  const revisions = (await readdir(root)).filter(name => name.startsWith('flow.edited-'));
  assert.equal(revisions.length, 2);

  const explicit = join(root, 'revision.json');
  await editor.saveRevision(explicit);
  assert.equal((await stat(explicit)).isFile(), true);
  assert.deepEqual(await readFile(path), rawBefore);
});

test('auto-save keeps one stable working copy, supports revert and inserts shell steps', async t => {
  const { root, path, editor } = await fixture(t);
  const rawBefore = await readFile(path);
  editor.updateStep('type-address', {
    target: { kind: 'element', role: 'textfield', name: 'Address field' },
  });
  const saved = await editor.saveWorkingCopy();
  assert.equal(saved.path, join(root, 'flow.edited.json'));
  assert.equal(existsSync(saved.path), true);
  assert.equal(editor.replayTarget().kind, 'revision');
  assert.deepEqual(await readFile(path), rawBefore, 'auto-save never rewrites the recording');

  assert.equal(editor.revert(), true);
  assert.equal(editor.replayTarget().path, path);
  await editor.saveWorkingCopy();
  assert.deepEqual(await readFile(path), rawBefore);

  editor.insertStep(0, { id: 'shell-1', kind: 'shell', shell: true, command: 'printf ok' });
  assert.equal(editor.flow.steps[0].kind, 'shell');
  editor.replaceStep('shell-1', { id: 'ignored', kind: 'shell', shell: true, command: 'printf changed' });
  assert.equal(editor.flow.steps[0].id, 'shell-1');
  assert.equal(editor.flow.steps[0].command, 'printf changed');
  assert.equal(editor.validate().ok, true);
});

test('drag endpoints use the same element target rules', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cuekeeper-workbench-drag-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'drag.json');
  const scope = {
    kind: 'window', app: 'com.apple.finder', windowKey: 'downloads', windowTitle: 'Downloads',
  };
  await writeFile(path, JSON.stringify({
    version: 2, id: 'drag-flow', name: 'drag endpoints',
    steps: [{
      id: 'drag-1', kind: 'drag', scope,
      from: { kind: 'element', role: 'image', name: 'Source' },
      to: { kind: 'element', role: 'image', name: 'Target' },
      durationMs: 200,
    }],
  }));
  const editor = await loadEditableFlow(path);
  editor.updateStep('drag-1', {
    from: { kind: 'element', role: 'image', name: 'Source', index: 0 },
    to: { kind: 'point', x: 40, y: 50, element: { role: 'image', name: 'Target', index: 1 } },
  });
  assert.deepEqual(step(editor, 'drag-1').from, {
    kind: 'element', role: 'image', name: 'Source', index: 0,
  });
  assert.deepEqual(step(editor, 'drag-1').to, {
    kind: 'element', role: 'image', name: 'Target', index: 1,
  });
  assert.equal(editor.validate().ok, true);
});

test('save refuses the original path and invalid documents', async t => {
  const { path, editor } = await fixture(t);
  await assert.rejects(editor.saveRevision(path), error => error.code === 'ORIGINAL_OVERWRITE');

  editor.deleteStep('copy-address');
  await assert.rejects(editor.saveRevision(), error => {
    assert.equal(error.code, 'INVALID_FLOW');
    assert.equal(error.stepId, 'paste-address');
    assert.match(error.message, /copy source copy-address/);
    return true;
  });
});

test('undo and redo walk the in-memory stack and a refused op changes nothing', async t => {
  const { editor } = await fixture(t);
  const originalTarget = step(editor, 'type-address').target;
  assert.equal(editor.canUndo, false);
  assert.equal(editor.canRedo, false);

  editor.updateStep('type-address', { target: { kind: 'element', role: 'textfield', name: 'Changed' } });
  const changedTarget = step(editor, 'type-address').target;
  assert.equal(editor.canUndo, true);

  assert.equal(editor.undo(), true);
  assert.deepEqual(step(editor, 'type-address').target, originalTarget);
  assert.equal(editor.canRedo, true);

  assert.equal(editor.redo(), true);
  assert.deepEqual(step(editor, 'type-address').target, changedTarget);

  editor.undo();
  editor.updateStep('type-address', { target: { kind: 'element', role: 'textfield', name: 'Other' } });
  assert.equal(editor.canRedo, false, 'a new edit drops the redo branch');

  const before = editor.flow;
  const refused = editor.apply({ kind: 'update', id: 'missing-step', patch: { key: 'tab' } });
  assert.deepEqual(refused, {
    ok: false,
    error: {
      code: 'STEP_NOT_FOUND',
      message: 'step missing-step: no step with id missing-step',
      stepId: 'missing-step',
    },
  });
  assert.deepEqual(editor.flow, before);
});

test('apply covers update, move, insert and assert in one contract', async t => {
  const { editor } = await fixture(t);
  const scope = step(editor, 'wait-browser').scope;

  const update = editor.apply({
    kind: 'update', id: 'type-address', patch: { scope: { kind: 'window', windowTitle: 'Address bar' } },
  });
  assert.equal(update.ok, true);
  assert.equal(update.flow.steps.find(entry => entry.id === 'type-address').scope.windowTitle, 'Address bar');

  const move = editor.apply({ kind: 'move', id: 'assert-editor', toIndex: 0 });
  assert.equal(move.ok, true);
  assert.equal(move.flow.steps[0].id, 'assert-editor');

  const insert = editor.apply({
    kind: 'insert', index: 2, step: { id: 'wait-2', kind: 'wait', scope, check: { kind: 'window_exists', equals: true } },
  });
  assert.equal(insert.ok, true);
  assert.equal(insert.flow.steps[2].id, 'wait-2');

  const assertion = editor.apply({
    kind: 'assert', afterStepId: 'type-note',
    check: { target: { kind: 'window' }, expect: { property: 'exists', equals: true } },
  });
  assert.equal(assertion.ok, true);
  assert.ok(assertion.flow.steps.some(entry => entry.id === 'assert-1' && entry.kind === 'assert'));

  const bad = editor.apply({ kind: 'move', id: 'type-address', toIndex: 99 });
  assert.deepEqual(bad, {
    ok: false,
    error: {
      code: 'BAD_INDEX',
      message: 'step type-address: index 99 is outside 0..9',
      stepId: 'type-address',
      field: 'index',
    },
  });
});

test('process argument values survive editing and a save/reopen', async t => {
  const { root, editor } = await fixture(t);
  editor.insertStep(editor.flow.steps.length, {
    id: 'check-args', kind: 'assert',
    scope: { kind: 'process', name: 'controlled sleeper' },
    check: { kind: 'process_running', equals: true, args: ['--profile', 'a b'] },
  });
  // One item is one literal argv element: the space stays inside it, quotes
  // stay part of the value, and the array order is preserved.
  assert.deepEqual(step(editor, 'check-args').check.args, ['--profile', 'a b']);
  assert.equal(editor.validate().ok, true);

  editor.updateStep('check-args', {
    check: { kind: 'process_running', equals: true, args: ['--profile', 'a b', '"quoted arg"'] },
  });
  assert.deepEqual(step(editor, 'check-args').check.args, ['--profile', 'a b', '"quoted arg"']);

  // Arguments refine a name check; a full-path check and malformed values are
  // refused without touching the document.
  for (const [patch, code] of [
    [{ scope: { kind: 'process', path: '/usr/bin/sleeper' },
      check: { kind: 'process_running', equals: true, args: ['--profile'] } }, 'INVALID_STEP_SCHEMA'],
    [{ check: { kind: 'process_running', equals: true, args: ['a\nb'] } }, 'INVALID_STEP_SCHEMA'],
    [{ check: { kind: 'process_running', equals: true,
      args: Array.from({ length: 33 }, () => 'x') } }, 'INVALID_STEP_SCHEMA'],
  ]) {
    assert.throws(() => editor.updateStep('check-args', patch), error => {
      assert.equal(error.code, code, JSON.stringify(error));
      return true;
    });
  }
  editor.updateStep('check-args', {
    check: { kind: 'process_running', equals: true, args: ['--profile', 'a b', '--flag=值'] },
  });
  assert.deepEqual(step(editor, 'check-args').check.args, ['--profile', 'a b', '--flag=值']);

  const saved = await editor.saveRevision(join(root, 'process-args.json'));
  const reopened = await loadEditableFlow(saved.path);
  assert.deepEqual(step(reopened, 'check-args'), {
    id: 'check-args', kind: 'assert',
    scope: { kind: 'process', name: 'controlled sleeper' },
    check: { kind: 'process_running', equals: true, args: ['--profile', 'a b', '--flag=值'] },
  });
  assert.equal(reopened.validate().ok, true);
});

test('a recorded point click loads as a step and can be edited into an element', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cuekeeper-workbench-edit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'flow.json');
  const recorded = {
    version: 2,
    id: 'finder-package-click',
    name: 'Finder package click',
    steps: [{
      id: 'open-pkg', kind: 'click', count: 2,
      scope: { kind: 'window', app: 'com.apple.finder', windowKey: 'finder', windowTitle: 'Downloads' },
      target: { kind: 'point', point: [420, 300] },
    }],
  };
  await writeFile(path, JSON.stringify(recorded));

  const editor = await loadEditableFlow(path);
  assert.deepEqual(step(editor, 'open-pkg').target, { kind: 'point', point: [420, 300] });
  assert.equal(step(editor, 'open-pkg').count, 2);

  // The fallback target is editable: naming the element keeps the click intact.
  editor.setTarget('open-pkg', { kind: 'element', role: 'AXImage', name: 'Install Test.pkg' });
  assert.deepEqual(step(editor, 'open-pkg').target, {
    kind: 'element', role: 'AXImage', name: 'Install Test.pkg',
  });
  assert.equal(step(editor, 'open-pkg').count, 2);
  assert.equal(flowV2Check.Check(editor.flow), true);
  validateFlowV2(editor.flow);
});

test('a system check is inserted, edited and saved through the same edit contract', async t => {
  const { root, editor } = await fixture(t);
  const index = editor.flow.steps.length;
  editor.insertStep(index, {
    id: 'check-file', kind: 'assert',
    scope: { kind: 'file', path: '/Users/qa/Downloads/report.pdf' },
    check: { kind: 'file_exists', equals: true },
  });
  assert.deepEqual(step(editor, 'check-file'), {
    id: 'check-file', kind: 'assert',
    scope: { kind: 'file', path: '/Users/qa/Downloads/report.pdf' },
    check: { kind: 'file_exists', equals: true },
  });
  assert.equal(editor.validate().ok, true);

  // The expectation, the path and the process match are all editable.
  editor.updateStep('check-file', { check: { kind: 'file_exists', equals: false } });
  assert.equal(step(editor, 'check-file').check.equals, false);
  editor.updateStep('check-file', { scope: { kind: 'file', path: '/Users/qa/final report.pdf' } });
  assert.deepEqual(step(editor, 'check-file').scope, { kind: 'file', path: '/Users/qa/final report.pdf' });
  editor.updateStep('check-file', {
    scope: { kind: 'process', name: 'Safari' },
    check: { kind: 'process_running', equals: true },
  });
  assert.deepEqual(step(editor, 'check-file'), {
    id: 'check-file', kind: 'assert',
    scope: { kind: 'process', name: 'Safari' },
    check: { kind: 'process_running', equals: true },
  });
  assert.equal(editor.validate().ok, true);
  editor.updateStep('check-file', {
    scope: { kind: 'process', path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
  });
  assert.deepEqual(step(editor, 'check-file').scope,
    { kind: 'process', path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });

  // A path that is not absolute and climbing, a name with a slash, and two
  // process matchers at once are refused with their own code.
  for (const [patch, code] of [
    [{ scope: { kind: 'file', path: 'relative/x' } }, 'INVALID_PATH'],
    [{ scope: { kind: 'file', path: '/tmp/../etc/passwd' } }, 'INVALID_PATH'],
    [{ scope: { kind: 'process', name: 'Safari/Contents' } }, 'INVALID_PROCESS_NAME'],
    [{ scope: { kind: 'process', name: 'Safari', path: '/Applications/Safari.app' } }, 'SCOPE_PROCESS_AMBIGUOUS'],
    [{ scope: { kind: 'file' } }, 'SCOPE_PATH_REQUIRED'],
    [{ check: { kind: 'file_exists', equals: true } }, 'INVALID_STEP_SCHEMA'],
  ]) {
    assert.throws(() => editor.updateStep('check-file', patch), error => {
      assert.equal(error.code, code, JSON.stringify(error));
      return true;
    });
  }
  // Every refusal left the document on the last good value.
  assert.deepEqual(step(editor, 'check-file').scope,
    { kind: 'process', path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });
  assert.equal(step(editor, 'check-file').check.kind, 'process_running');

  // A saved revision reopens with the same check; nothing was inferred.
  const saved = await editor.saveRevision(join(root, 'system-check.json'));
  const reopened = await loadEditableFlow(saved.path);
  assert.deepEqual(step(reopened, 'check-file'), {
    id: 'check-file', kind: 'assert',
    scope: { kind: 'process', path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
    check: { kind: 'process_running', equals: true },
  });
  assert.equal(reopened.validate().ok, true);
});

// --- s11: menu_select edit, confirm_point, app paths, insert policy ---

const { EditError } = await import('../dist/workbench-edit.js');

async function menuFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'cuekeeper-workbench-menu-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'flow.json');
  const scope = { kind: 'window', app: 'com.apple.TextEdit', windowKey: 'notes', windowTitle: 'QA Notes' };
  await writeFile(path, JSON.stringify({
    version: 2, id: 'menu-edit', name: 'Menu edit',
    appPaths: { 'com.apple.TextEdit': '/Applications/TextEdit.app', 'com.apple.Finder': '/System/Library/CoreServices/Finder.app' },
    steps: [
      { id: 'menu', kind: 'menu_select', scope: { kind: 'app', app: 'com.apple.TextEdit' }, menuPath: ['File', 'Open Folder'] },
      { id: 'click-ok', kind: 'click', scope, target: { kind: 'element', role: 'button', name: 'Open' } },
      { id: 'point', kind: 'click', scope, target: { kind: 'point', point: [120, 80] } },
      { id: 'menu-finder', kind: 'menu_select', scope: { kind: 'app', app: 'com.apple.Finder' }, menuPath: ['File', 'New Finder Window'] },
    ],
  }, null, 2));
  return { root, path, editor: await loadEditableFlow(path) };
}

test('s11: menu_select menuPath is edited in place with the contract rules, and menu_select cannot be hand-inserted', async t => {
  const { editor } = await menuFixture(t);
  assert.deepEqual(step(editor, 'menu').menuPath, ['File', 'Open Folder']);
  editor.updateStep('menu', { menuPath: ['File', 'Export', 'As PDF'] });
  assert.deepEqual(step(editor, 'menu').menuPath, ['File', 'Export', 'As PDF']);
  editor.undo();
  assert.deepEqual(step(editor, 'menu').menuPath, ['File', 'Open Folder']);

  // Invalid paths refuse the edit with INVALID_MENU_PATH and leave the document untouched.
  const before = JSON.stringify(editor.flow);
  for (const [bad, pattern] of [
    [['File'], /2 to 4 levels/],
    [['A', 'B', 'C', 'D', 'E'], /2 to 4 levels/],
    [['File', ''], /1-256/],
    [['File', 'x'.repeat(257)], /1-256/],
    [['View', 'View'], /repeats/],
  ]) {
    assert.throws(() => editor.updateStep('menu', { menuPath: bad }), error => {
      assert.equal(error.code, 'INVALID_MENU_PATH');
      assert.equal(error.stepId, 'menu');
      assert.match(error.message, pattern);
      return true;
    });
  }
  assert.throws(() => editor.updateStep('menu', { menuPath: 'File' }), error => error.code === 'INVALID_MENU_PATH');
  assert.equal(JSON.stringify(editor.flow), before, 'a refused menu path edit changes nothing');
  assert.equal(editor.validate().ok, true);

  // menuPath belongs only to menu_select.
  assert.throws(() => editor.updateStep('click-ok', { menuPath: ['File', 'Save'] }), error => error.code === 'FIELD_NOT_ON_STEP');

  // A menu step is edited in place but never inserted by hand.
  assert.throws(() => editor.insertStep(0, {
    id: 'hand-menu', kind: 'menu_select', scope: { kind: 'app', app: 'com.apple.TextEdit' }, menuPath: ['File', 'Save'],
  }), error => error.code === 'STEP_KIND_NOT_INSERTABLE');
});

test('s11: deleting other steps keeps the pinned appPaths of menu_select apps; pruning drops unused apps only', async t => {
  const { editor } = await menuFixture(t);
  editor.deleteStep('menu-finder');
  assert.deepEqual(Object.keys(editor.flow.appPaths), ['com.apple.TextEdit'],
    'the Finder menu step was the last user of its app path');
  editor.deleteStep('menu');
  assert.deepEqual(Object.keys(editor.flow.appPaths), ['com.apple.TextEdit'],
    'the menu_select step still references TextEdit');
  assert.equal(editor.validate().ok, true, JSON.stringify(editor.validate()));
});

test('s11: confirm_point stamps a UTC millisecond at and a digest; confirmPoint validates its inputs', async t => {
  const { editor } = await menuFixture(t);
  const { confirmedPointState, pointConfirmDigest, dryRunFlowV2 } = await import('@cuekeeper/shared/flow-v2');
  editor.confirmPoint('point', '2026-12-16T01:02:03.004Z');
  const confirmed = step(editor, 'point').target.confirmed;
  assert.deepEqual(confirmed, {
    by: 'operator', at: '2026-12-16T01:02:03.004Z',
    stepDigest: pointConfirmDigest({ scope: step(editor, 'point').scope, target: { kind: 'point', point: [120, 80] } }),
  });
  assert.equal(confirmedPointState(step(editor, 'point')), 'confirmed');
  assert.equal(dryRunFlowV2(editor.flow).entries.find(entry => entry.id === 'point').status, 'resolved');

  // Bad timestamps, non-point steps and element clicks are refused.
  assert.throws(() => editor.confirmPoint('point', '2026-12-16 01:02:03'), error => error.code === 'INVALID_CONFIRM_TIME');
  assert.throws(() => editor.confirmPoint('point', '2026-12-16T01:02:03Z'), error => error.code === 'INVALID_CONFIRM_TIME');
  assert.throws(() => editor.confirmPoint('click-ok'), error => error.code === 'NOT_A_POINT_CLICK');
  assert.throws(() => editor.confirmPoint('nope'), error => error.stepId === 'nope');

  // Replacing the target with an element clears the confirmation with the point.
  editor.confirmPoint('point', '2026-12-16T01:02:03.004Z');
  editor.setTarget('point', { kind: 'point', x: 130, y: 80, element: { role: 'group', name: 'canvas' } });
  assert.equal(step(editor, 'point').target.kind, 'element');
  assert.equal(step(editor, 'point').target.confirmed, undefined);
  // Editing button / count / scope clears the confirmation so the chip returns to 需确认.
  const fresh = await menuFixture(t);
  fresh.editor.confirmPoint('point', '2026-12-16T01:02:03.004Z');
  fresh.editor.updateStep('point', { button: 'right' });
  assert.equal(step(fresh.editor, 'point').target.confirmed, undefined);
  fresh.editor.confirmPoint('point', '2026-12-16T01:02:03.004Z');
  fresh.editor.updateStep('point', { count: 2 });
  assert.equal(step(fresh.editor, 'point').target.confirmed, undefined);
  fresh.editor.confirmPoint('point', '2026-12-16T01:02:03.004Z');
  fresh.editor.updateStep('point', { scope: { kind: 'window', app: 'com.apple.TextEdit', windowKey: 'other', windowTitle: 'Other' } });
  assert.equal(step(fresh.editor, 'point').target.confirmed, undefined);
});

test('s11: confirm_point via apply() and the batch failureCategory maps MENU_* codes to locator', async t => {
  const { editor } = await menuFixture(t);
  const result = editor.apply({ kind: 'confirm_point', id: 'point', at: '2026-12-16T01:02:03.004Z' });
  assert.equal(result.flow.steps.find(entry => entry.id === 'point').target.confirmed.by, 'operator');
  const { failureCategory } = await import('../dist/workbench-batch.js');
  for (const code of ['MENU_NOT_FOUND', 'MENU_ITEM_NOT_FOUND', 'MENU_ITEM_AMBIGUOUS']) {
    assert.equal(failureCategory(code), 'locator', code);
  }
  assert.equal(failureCategory('SECURE_INPUT'), 'permission');
  assert.equal(failureCategory('UNSAFE_POINT'), 'locator');
  assert.equal(failureCategory('SOMETHING_NEW'), 'unknown');
  void EditError;
});
