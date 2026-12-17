import assert from 'node:assert/strict';
import test from 'node:test';
import { parseSnapshot, resolveWithEvidence, toLocator } from '@cuekeeper/shared/locator';

// s11: a sheet folded into the host window's tree (AXSheet on the host
// AXWindow). The host window carries a toolbar button with the same title as
// the sheet's default button; a locator recorded inside the sheet must never
// resolve to the host's button and vice versa.

function hostWithSheet() {
  return parseSnapshot({
    complete: true,
    window: { id: 'w-21', title: 'QA Notes' },
    tree: {
      role: 'window', name: 'QA Notes', bounds: { x: 100, y: 100, width: 800, height: 600 },
      children: [
        {
          role: 'toolbar', ref_id: '@w21:e1',
          children: [{ role: 'button', name: '打开', ref_id: '@w21:e2', bounds: { x: 120, y: 112, width: 80, height: 28 } }],
        },
        {
          role: 'sheet', ref_id: '@w21:e3', bounds: { x: 200, y: 200, width: 500, height: 240 },
          children: [
            {
              role: 'splitgroup', ref_id: '@w21:e4',
              children: [
                { role: 'button', name: '打开', ref_id: '@w21:e5', bounds: { x: 620, y: 400, width: 72, height: 28 } },
                { role: 'button', name: '取消', ref_id: '@w21:e6', bounds: { x: 540, y: 400, width: 72, height: 28 } },
              ],
            },
          ],
        },
      ],
    },
  }, { app: '', window: 'QA Notes' });
}

test('a locator whose path carries the sheet segment picks the sheet button, not the host toolbar button', () => {
  const snapshot = hostWithSheet();
  const locator = {
    kind: 'element', role: 'button', name: '打开',
    path: ['window', 'sheet', 'splitgroup', 'button'],
  };
  const resolution = resolveWithEvidence(snapshot, locator);
  assert.equal(resolution.located.node.ref, '@w21:e5');
  assert.ok(['exact', 'path'].includes(resolution.strategy));
});

test('a locator recorded in the host window keeps its own button', () => {
  const snapshot = hostWithSheet();
  const locator = {
    kind: 'element', role: 'button', name: '打开',
    path: ['window', 'toolbar', 'button'],
  };
  const resolution = resolveWithEvidence(snapshot, locator);
  assert.equal(resolution.located.node.ref, '@w21:e2');
  assert.ok(['exact', 'path'].includes(resolution.strategy));
});

test('a host-rooted path without the sheet segment never picks the sheet button', () => {
  const snapshot = hostWithSheet();
  // The path names a host-window path, so the sheet's "打开" is not a
  // candidate even though its role path is shorter than the recorded one.
  const hostOnly = resolveWithEvidence(snapshot, {
    kind: 'element', role: 'button', name: '打开', path: ['window', 'toolbar', 'button'],
  });
  assert.equal(hostOnly.located.node.ref, '@w21:e2');
  assert.throws(
    () => resolveWithEvidence(snapshot, { kind: 'element', role: 'button', name: '取消', path: ['window', 'splitgroup', 'button'] }),
    error => error.code === 'NOT_FOUND',
    'a host-rooted path must not resolve the sheet-only button',
  );
  // Without any path the two "打开" buttons are ambiguous, never guessed.
  assert.throws(
    () => resolveWithEvidence(snapshot, { kind: 'element', role: 'button', name: '打开' }),
    error => error.code === 'AMBIGUOUS',
  );
});

test('a path with the sheet segment never resolves to a host control that is not inside a sheet', () => {
  const snapshot = hostWithSheet();
  const locator = {
    kind: 'element', role: 'button', name: '打开',
    path: ['window', 'sheet', 'toolbar', 'button'],
  };
  // The sheet has no toolbar button; the host toolbar's "打开" is not inside
  // a sheet and never matches this sheet locator: no tool made the answer unique.
  let outcome;
  try { outcome = { resolved: resolveWithEvidence(snapshot, locator).located.node.ref }; } catch (error) { outcome = { code: error.code }; }
  assert.notEqual(outcome.resolved, '@w21:e2', 'the host toolbar button is never the answer for a sheet locator');
  // A truncated path (not window-rooted) cannot separate the two buttons.
  assert.throws(
    () => resolveWithEvidence(snapshot, { kind: 'element', role: 'button', name: '打开', path: ['splitgroup', 'button'] }),
    error => error.code === 'AMBIGUOUS' || error.code === 'NOT_FOUND',
  );
});

test('a sheet locator survives replay when the host toolbar has no same-named button', () => {
  const snapshot = hostWithSheet();
  // The toolbar button is gone: the sheet's unique "打开" resolves by exact.
  const trimmed = JSON.parse(JSON.stringify(snapshot));
  trimmed.tree.children[0].children = [];
  const locator = { kind: 'element', role: 'button', name: '打开', path: ['window', 'sheet', 'splitgroup', 'button'] };
  const resolution = resolveWithEvidence(trimmed, locator);
  assert.equal(resolution.located.node.ref, '@w21:e5');
  assert.equal(resolution.strategy, 'exact');
});

test('toLocator on a sheet control records the sheet in its path and its sheet context', () => {
  const snapshot = hostWithSheet();
  const sheetButton = snapshot.tree.children[1].children[0].children[0];
  const locator = toLocator(snapshot, { node: sheetButton, path: ['window', 'sheet', 'splitgroup', 'button'] });
  assert.equal(locator.role, 'button');
  assert.equal(locator.name, '打开');
  assert.deepEqual(locator.path, ['window', 'sheet', 'splitgroup', 'button']);
  const back = resolveWithEvidence(snapshot, locator);
  assert.equal(back.located.node.ref, '@w21:e5');
  assert.ok(['exact', 'path', 'context'].includes(back.strategy));
});
