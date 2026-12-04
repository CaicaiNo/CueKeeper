import assert from 'node:assert/strict';
import test from 'node:test';

import { resolve, resolveWithEvidence, toLocator } from '@cuekeeper/shared/locator';

const node = (role, name = '', children = [], extra = {}) => ({
  role, name, states: [], secure: false, children, ...extra,
});
const snapshot = tree => ({ windowId: 'w-test', tree });
const child = (parent, index) => parent.children[index];

test('a unique control still records its role path and identifier', () => {
  const settings = node('group', '设置', [], { identifier: 'settings-panel' });
  const tree = node('window', '', [settings]);
  const locator = toLocator(snapshot(tree), {
    node: settings,
    path: ['window', 'group'],
  });
  assert.deepEqual(locator.path, ['window', 'group']);
  assert.equal(locator.identifier, 'settings-panel');
  assert.equal(locator.index, undefined);
});

test('a recorded path resolves one of several same-named groups', () => {
  const first = node('group', '设置');
  const second = node('group', '设置');
  const tree = node('window', '', [first, node('group', '', [second])]);
  const snap = snapshot(tree);
  const locator = toLocator(snap, { node: first, path: ['window', 'group'] });
  assert.deepEqual(locator.path, ['window', 'group']);
  assert.equal(resolve(snap, locator).node, first);
  assert.throws(
    () => resolve(snap, { kind: 'element', role: 'group', name: '设置' }),
    error => error.code === 'AMBIGUOUS' && /matched 2/.test(error.message));
});

test('a missing cell falls back to a unique row with the same name', () => {
  const row = node('row', '图片');
  const snap = snapshot(node('window', '', [node('group', '', [row])]));
  assert.equal(resolve(snap, {
    kind: 'element', role: 'cell', name: '图片',
  }).node, row);
});

test('a missing cell falls back to a unique statictext with the same name', () => {
  const label = node('statictext', '图片');
  const snap = snapshot(node('window', '', [
    node('group', '', [node('row', '', [node('cell', '', [label])])]),
  ]));
  assert.equal(resolve(snap, {
    kind: 'element', role: 'cell', name: '图片',
  }).node, label);
});

test('a static text locator falls back to a unique text node', () => {
  const text = node('text', '下载');
  const snap = snapshot(node('window', '', [node('group', '', [text])]));
  assert.equal(resolve(snap, {
    kind: 'element', role: 'statictext', name: '下载',
  }).node, text);
});

test('a button locator falls back to a unique toolbar button', () => {
  const toolbar = node('toolbar button', '保存');
  const snap = snapshot(node('window', '', [node('toolbar', '', [toolbar])]));
  assert.equal(resolve(snap, {
    kind: 'element', role: 'button', name: '保存',
  }).node, toolbar);
});

test('a missing cell does not choose between same-named rows', () => {
  const tree = node('window', '', [
    node('row', '图片'),
    node('group', '', [node('row', '图片')]),
  ]);
  assert.throws(
    () => resolve(snapshot(tree), { kind: 'element', role: 'cell', name: '图片' }),
    error => error.code === 'AMBIGUOUS' && /matched 2 fallback elements/.test(error.message));
});

test('a path that no longer matches falls back to a unique name', () => {
  const only = node('group', '设置');
  const snap = snapshot(node('window', '', [node('group', '', [only])]));
  const stale = {
    kind: 'element', role: 'group', name: '设置', path: ['window', 'group'],
  };
  assert.equal(resolve(snap, stale).node, only);
});

test('a stale path does not guess when the name is still ambiguous', () => {
  const tree = node('window', '', [
    node('group', '设置'),
    node('group', '', [node('group', '设置')]),
  ]);
  const stale = {
    kind: 'element', role: 'group', name: '设置',
    path: ['window', 'group', 'group', 'group'],
  };
  assert.throws(
    () => resolve(snapshot(tree), stale),
    error => error.code === 'AMBIGUOUS' && /matched 2/.test(error.message));
});

test('a path-less duplicate stays ambiguous instead of guessing', () => {
  const tree = node('window', '', [
    node('group', '设置'),
    node('group', '设置'),
  ]);
  assert.throws(
    () => resolve(snapshot(tree), { kind: 'element', role: 'group', name: '设置' }),
    error => error.code === 'AMBIGUOUS' && /matched 2/.test(error.message));
});

test('an identifier wins over duplicate names', () => {
  const wanted = node('group', '设置', [], { identifier: 'right-settings' });
  const other = node('group', '设置', [], { identifier: 'other-settings' });
  const snap = snapshot(node('window', '', [other, wanted]));
  const identified = {
    kind: 'element', role: 'group', name: '设置', identifier: 'right-settings',
  };
  assert.equal(resolve(snap, identified).node, wanted);
  // A missing identifier may fall back to a unique name, but not choose a
  // same-named sibling.
  assert.throws(
    () => resolve(snap, {
      kind: 'element', role: 'group', name: '设置', identifier: 'gone',
    }),
    error => error.code === 'AMBIGUOUS');
});

test('an index resolves same-named controls with the same role path', () => {
  const first = node('group', '设置');
  const second = node('group', '设置');
  const tree = node('window', '', [first, second]);
  const snap = snapshot(tree);
  assert.throws(
    () => resolve(snap, { kind: 'element', role: 'group', name: '设置' }),
    error => error.code === 'AMBIGUOUS');
  const locator = toLocator(snap, { node: second, path: ['window', 'group'] });
  assert.equal(locator.index, 1);
  assert.equal(resolve(snap, locator).node, second);
});

test('a named ancestor separates same-named controls when the path changes', () => {
  const left = node('group', 'Left section', [node('button', '设置')]);
  const right = node('group', 'Right section', [node('button', '设置')]);
  const tree = node('window', '', [left, right]);
  const snap = snapshot(tree);
  const target = right.children[0];
  const locator = toLocator(snap, {
    node: target,
    path: ['window', 'group', 'button'],
  });
  assert.deepEqual(locator.context, [{ role: 'group', name: 'Right section' }]);
  // The path and index both described the old tree; the named ancestor still
  // identifies the control after the section is wrapped in another group.
  const moved = snapshot(node('window', '', [
    left, node('group', '', [right]),
  ]));
  const { index, ...withoutPosition } = locator;
  assert.equal(index, 1);
  const found = resolveWithEvidence(moved, withoutPosition);
  assert.equal(found.located.node, target);
  assert.equal(found.strategy, 'context');
  assert.deepEqual(found.context, [{ role: 'group', name: 'Right section' }]);
});

test('a context tie stays ambiguous instead of guessing', () => {
  const section = (name, children) => node('group', name, children);
  const button = () => node('button', '设置');
  const tree = node('window', '', [
    section('Same', [button()]),
    section('Same', [button()]),
  ]);
  const locator = {
    kind: 'element', role: 'button', name: '设置',
    context: [{ role: 'group', name: 'Same' }],
  };
  assert.throws(
    () => resolveWithEvidence(snapshot(tree), locator),
    error => error.code === 'AMBIGUOUS' && /matched 2/.test(error.message));
});

test('resolution evidence names the matcher that made the answer unique', () => {
  const unique = node('button', '保存');
  const exactSnap = snapshot(node('window', '', [unique]));
  assert.equal(resolveWithEvidence(exactSnap, {
    kind: 'element', role: 'button', name: '保存',
  }).strategy, 'exact');

  const identified = node('group', '设置', [], { identifier: 'right-settings' });
  const other = node('group', '设置', [], { identifier: 'left-settings' });
  const identifiedSnap = snapshot(node('window', '', [other, identified]));
  assert.equal(resolveWithEvidence(identifiedSnap, {
    kind: 'element', role: 'group', name: '设置', identifier: 'right-settings',
  }).strategy, 'identifier');

  const toolbar = node('toolbar button', '保存');
  const toolbarSnap = snapshot(node('window', '', [node('toolbar', '', [toolbar])]));
  assert.equal(resolveWithEvidence(toolbarSnap, {
    kind: 'element', role: 'button', name: '保存',
  }).strategy, 'role-group');

  const first = node('group', '设置');
  const second = node('group', '', [node('group', '设置')]);
  const pathSnap = snapshot(node('window', '', [first, second]));
  assert.equal(resolveWithEvidence(pathSnap, {
    kind: 'element', role: 'group', name: '设置', path: ['window', 'group', 'group'],
  }).strategy, 'path');

  const indexed = node('group', '设置');
  const otherIndex = node('group', '设置');
  const indexSnap = snapshot(node('window', '', [indexed, otherIndex]));
  assert.equal(resolveWithEvidence(indexSnap, {
    kind: 'element', role: 'group', name: '设置', index: 1,
  }).strategy, 'index');
});

test('a deep path beyond the schema limit is not recorded', () => {
  let tree = node('window', '', [node('group', '设置')]);
  for (let depth = 0; depth < 52; depth += 1) {
    tree = node('group', '', [tree]);
  }
  // The target itself is shallow; the root path is longer than the schema cap.
  const target = tree;
  const locator = toLocator(snapshot(tree), { node: target, path: Array(52).fill('group') });
  assert.equal(locator.path, undefined);
});
