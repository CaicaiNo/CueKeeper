import assert from 'node:assert/strict';
import test from 'node:test';
import { Fault } from '@cuekeeper/shared/locator';
import { ScopeResolver, isActivationWindow, isOwnSheetSurface, isSheetSurface } from '../dist/scope.js';

const scope = { kind: 'window', app: 'com.example.Electron', windowKey: 'main', windowTitle: 'Notes' };

/**
 * The driver focuses the window but its own settle check reports ACTION_FAILED,
 * which is what VS Code does on macOS. The observed inventory is the only
 * evidence that decides whether that failure is real.
 */
function resolverWith({ focused }) {
  const windows = [{ id: 'w-11', title: 'Notes', isFocused: focused, pid: 42 }];
  const desktop = {
    async focusWindow() {
      throw new Fault('ACTION_FAILED', 'fixture-driver focus-window returned ACTION_FAILED');
    },
    async listAllWindows() {
      return windows;
    },
  };
  const identity = {
    pid: 42,
    processInstance: 'instance-1',
    async prepare() {
      return { pid: 42, startedAt: 'instance-1' };
    },
    async ownedWindows() {
      return windows;
    },
    async focusOwnedWindow(target) {
      await target.focusWindow('w-11');
    },
  };
  return new ScopeResolver({
    desktop, identityFor: () => identity, signal: new AbortController().signal,
    wait: async () => {},
  });
}

test('a window that reports itself focused passes a failed driver settle check', async () => {
  const resolver = resolverWith({ focused: true });
  const binding = await resolver.focusAfter(scope);
  assert.equal(binding.windowId, 'w-11');
  assert.equal(binding.focusGeneration, 1);
  assert.equal(resolver.foreground, 'w-11');
});

test('the same driver failure stays fatal when the window is not focused', async () => {
  const resolver = resolverWith({ focused: false });
  await assert.rejects(() => resolver.focusAfter(scope), error => error.code === 'ACTION_FAILED');
  assert.equal(resolver.foreground, undefined);
});

function focusWorld(initial) {
  const state = { focused: initial, focusCalls: [] };
  const desktop = {
    async focusedWindow() { return state.focused; },
    async focusWindow(windowId) {
      state.focusCalls.push(windowId);
      state.focused = { id: windowId, title: 'Notes', pid: 42 };
    },
  };
  const identity = {
    pid: 42,
    processInstance: 'instance-1',
    async prepare() { return { pid: 42, startedAt: 'instance-1' }; },
    async ownedWindows() { return [{ id: 'w-11', title: 'Notes', pid: 42, isFocused: true }]; },
    async focusOwnedWindow(target) { await target.focusWindow('w-11'); },
  };
  const resolver = new ScopeResolver({
    desktop, identityFor: () => identity, signal: new AbortController().signal,
    sameAppFocusGraceMs: 200, otherAppFocusGraceMs: 20, focusPollMs: 5,
    wait: async () => {},
  });
  return { state, desktop, resolver };
}

test('a same-app sheet may keep focus while the bound window returns', async () => {
  const { desktop, resolver } = focusWorld({ id: 'w-11', title: 'Notes', pid: 42 });
  const binding = await resolver.focusAfter(scope);
  let polls = 0;
  const sheet = { id: 'w-12', title: '安装进度', pid: 42, appName: 'Installer' };
  desktop.focusedWindow = async () => {
    polls += 1;
    return polls >= 3 ? { id: 'w-11', title: 'Notes', pid: 42 } : sheet;
  };
  await resolver.confirmForeground(binding);
  assert.equal(binding.windowId, 'w-11');
  assert.ok(polls >= 3, 'the run waited for the same-app sheet to close');
});

test('an unrelated app that takes the foreground stops with its identity evidence', async () => {
  const { state, resolver } = focusWorld({ id: 'w-11', title: 'Notes', pid: 42 });
  const binding = await resolver.focusAfter(scope);
  state.focused = {
    id: 'w-12', title: 'Terminal', pid: 43, appName: 'Terminal',
    bundleId: 'com.apple.Terminal',
  };
  await assert.rejects(
    resolver.confirmForeground(binding),
    error => error.code === 'FOCUS_INTERRUPTED' &&
      /"Terminal" \(Terminal, pid 43, w-12\)/.test(error.message) &&
      error.detail?.windowId === 'w-12' &&
      error.detail?.app === 'Terminal' &&
      error.detail?.bundleId === 'com.apple.Terminal' &&
      error.detail?.pid === 43 &&
      error.detail?.expectedWindowId === 'w-11');
});

test('HAOC-222 review 2: a deadline that passed during the foreground read starts no focus', async () => {
  // The proof observed another window in front, so it would focus the bound one.
  // The caller's deadline passed while that read was in flight; the focus command
  // must not be issued even though the deadline's own timer has not fired.
  const windows = [
    { id: 'w-11', title: 'Notes', isFocused: false, pid: 42 },
    { id: 'w-12', title: 'Other', isFocused: true, pid: 43 },
  ];
  const calls = [];
  const desktop = {
    async focusedWindow() {
      return { id: 'w-12', title: 'Other' };
    },
    async focusWindow(windowId) {
      calls.push(windowId);
    },
  };
  const identity = {
    pid: 42,
    processInstance: 'instance-1',
    async prepare() {
      return { pid: 42, startedAt: 'instance-1' };
    },
    async ownedWindows() {
      return windows;
    },
    async focusOwnedWindow(target) {
      await target.focusWindow('w-11');
    },
  };
  const resolver = new ScopeResolver({
    desktop, identityFor: () => identity, signal: new AbortController().signal,
    wait: async () => {},
  });
  const binding = {
    app: 'com.example.Electron', windowKey: 'main', pid: 42, processInstance: 'instance-1',
    windowNumber: 11, windowId: 'w-11', title: 'Notes', observedTitle: 'Notes', focusGeneration: 0,
  };

  await assert.rejects(
    resolver.confirmForeground(binding, undefined, () => {
      throw new Fault('TARGET_NOT_READY', 'the readiness deadline passed during the foreground read');
    }),
    /readiness deadline passed/,
  );
  assert.deepEqual(calls, [], 'no focus command follows a foreground read that outlived the deadline');

  // Control: the same foreground state does focus when the deadline still holds.
  await resolver.confirmForeground(binding);
  assert.deepEqual(calls, ['w-11'], 'the guard is the only reason the focus was withheld');
});


// --- s11: a sheet of the bound host window keeps the foreground -------------

// The real driver shape: the binding's processInstance is the JS identity
// session's launch timestamp (a string) and the driver's WindowInfo carries
// the pid as a number (desktop.ts windowList). sheetWorld keeps that shape so
// the sheet acceptance is tested on what a real host reports.
const HOST_STARTED_AT = '2026-12-16T08:00:00.000Z';
const HOST_PID = 42;
const HOST_NUMBER = 11;

function sheetWorld(focusedWindowInfo, { ownedWindows } = {}) {
  const state = { focusCalls: [], reads: 0 };
  const host = {
    id: 'w-11', title: 'Notes', pid: HOST_PID, processInstance: HOST_PID, role: 'window', windowNumber: HOST_NUMBER,
  };
  const desktop = {
    async focusedWindow() { state.reads += 1; return state.focused; },
    async focusWindow(windowId) {
      state.focusCalls.push(windowId);
      state.focused = host;
    },
  };
  const identity = {
    pid: HOST_PID,
    processInstance: HOST_STARTED_AT,
    async prepare() { return { pid: HOST_PID, startedAt: HOST_STARTED_AT }; },
    async ownedWindows() { return ownedWindows ?? [host]; },
    async focusOwnedWindow(target) { await target.focusWindow('w-11'); },
  };
  state.focused = focusedWindowInfo;
  const resolver = new ScopeResolver({
    desktop, identityFor: () => identity, signal: new AbortController().signal,
    sameAppFocusGraceMs: 60, otherAppFocusGraceMs: 20, focusPollMs: 5,
    wait: async () => {},
  });
  const binding = {
    app: 'com.example.Notes', windowKey: 'main', pid: HOST_PID, processInstance: HOST_STARTED_AT,
    windowNumber: HOST_NUMBER, windowId: 'w-11', title: 'Notes', observedTitle: 'Notes', focusGeneration: 1,
  };
  return { state, resolver, binding, desktop, host };
}

/** A focused WindowInfo as desktop.focusedWindow() parses it from the driver. */
function focusedSheet(overrides = {}) {
  return {
    id: 'w-12', title: '保存', pid: HOST_PID, processInstance: HOST_PID, role: 'sheet',
    isFocused: true, ownerWindowNumber: HOST_NUMBER, ...overrides,
  };
}

test('a sheet of the bound host window passes confirmForeground at once and becomes the expected foreground', async () => {
  // Real driver shape: string binding instance vs numeric focused pid.
  const { state, resolver, binding } = sheetWorld(focusedSheet());
  assert.equal(typeof binding.processInstance, 'string');
  const startedAt = performance.now();
  await resolver.confirmForeground(binding);
  assert.equal(state.reads, 1, 'a single foreground read; no same-app grace wait, no focus call');
  assert.deepEqual(state.focusCalls, []);
  assert.equal(resolver.foreground, 'w-12', 'the accepted sheet is the expected foreground while it holds focus');
  assert.ok(performance.now() - startedAt < 50, 'accepted before the same-app grace could run');
});

test('a sheet of the bound host window stays accepted across a second confirmForeground read', async () => {
  const { state, resolver, binding } = sheetWorld(focusedSheet());
  await resolver.confirmForeground(binding);
  await resolver.confirmForeground(binding);
  assert.equal(state.reads, 2);
  assert.deepEqual(state.focusCalls, []);
  assert.equal(resolver.foreground, 'w-12');
});

test('a sheet reported without a processInstance (older driver) is still accepted for the same pid', async () => {
  const sheet = focusedSheet();
  delete sheet.processInstance;
  const { state, resolver, binding } = sheetWorld(sheet);
  await resolver.confirmForeground(binding);
  assert.equal(state.reads, 1);
  assert.deepEqual(state.focusCalls, []);
  assert.equal(resolver.foreground, 'w-12');
});

test('a sheet of another pid, a dialog, a background sheet, or a sheet of another host is not accepted', async () => {
  const cases = [
    ['xpc service sheet: different pid', focusedSheet({ id: 'w-12', title: '打开', pid: 77, processInstance: 77 })],
    ['sheet whose driver pid marker disagrees with its pid', focusedSheet({ processInstance: 77 })],
    ['dialog is not a sheet', focusedSheet({ role: 'dialog' })],
    ['sheet not focused', focusedSheet({ isFocused: false })],
    ['sheet of another host window', focusedSheet({ ownerWindowNumber: 99 })],
    ['sheet whose host number the driver did not report', (() => { const s = focusedSheet(); delete s.ownerWindowNumber; return s; })()],
    ['window whose role the driver did not report', (() => { const s = focusedSheet(); delete s.role; return s; })()],
    ['normal second window', focusedSheet({ role: 'window' })],
    ['untitled window', focusedSheet({ title: '', role: 'window' })],
  ];
  for (const [label, focused] of cases) {
    assert.equal(isOwnSheetSurface({ pid: HOST_PID, processInstance: HOST_STARTED_AT, windowNumber: HOST_NUMBER }, focused),
      false, label);
    // With the bound host window established as the expected foreground (set
    // through confirmForeground, not poked in), a same-app window that is not
    // an own sheet holding focus must walk the same-app grace: it is never
    // accepted at once, and when it stays in front the grace fails closed with
    // FOCUS_INTERRUPTED instead of treating it as the sheet surface.
    const { state, resolver, binding, host } = sheetWorld(focused);
    state.focused = host;
    await resolver.confirmForeground(binding);
    assert.equal(resolver.foreground, 'w-11', `${label}: the bound window is expected before the case`);
    state.focused = focused;
    const before = state.reads;
    await assert.rejects(
      resolver.confirmForeground(binding),
      error => error.code === 'FOCUS_INTERRUPTED',
      `${label}: another window is not accepted as the sheet surface and the grace fails closed`);
    assert.ok(state.reads > before, `${label}: the same-app grace polled the foreground`);
    assert.deepEqual(state.focusCalls, [], `${label}: no focus call is issued for a window that is not an own sheet`);
    assert.notEqual(resolver.foreground, 'w-12', `${label}: another window is not accepted as the sheet surface`);
    assert.equal(resolver.foreground, 'w-11', `${label}: the expected foreground is the bound window, never w-12`);
  }
});

test('with an expected foreground set, a same-app window that is not an own sheet walks the grace and stops at FOCUS_INTERRUPTED', async () => {
  // The run already expects the bound host window w-11 (an earlier step stood
  // in it). A same-app window that is not an own sheet takes focus and stays
  // there: the removed dead branch must not raise on it, and the surviving
  // grace path waits (polled reads, no focus call) until it fails closed.
  const other = focusedSheet({ role: 'window', id: 'w-13', title: '笔记' });
  delete other.ownerWindowNumber;
  const { state, resolver, binding, host } = sheetWorld(other);
  state.focused = host;
  await resolver.confirmForeground(binding);
  assert.equal(resolver.foreground, 'w-11', 'the expected foreground is set to the bound host window');
  const readsAfterSet = state.reads;
  state.focused = other;
  const startedAt = performance.now();
  await assert.rejects(
    resolver.confirmForeground(binding),
    error => error.code === 'FOCUS_INTERRUPTED' && /same-app sheet or window/.test(error.message),
  );
  assert.ok(state.reads - readsAfterSet >= 2, 'the same-app grace polled the foreground instead of accepting at once');
  assert.deepEqual(state.focusCalls, [], 'no focus call is issued while the same-app grace runs');
  assert.ok(performance.now() - startedAt >= 40, 'the same-app grace was actually waited out');
  assert.equal(resolver.foreground, 'w-11', 'the expected foreground stays the bound host window, not the other window');
});

test('isOwnSheetSurface and isSheetSurface expose the sheet contract directly', async () => {
  const binding = { pid: HOST_PID, processInstance: HOST_STARTED_AT, windowNumber: HOST_NUMBER };
  assert.equal(isOwnSheetSurface(binding, focusedSheet({ title: '' })), true);
  assert.equal(isOwnSheetSurface(binding, undefined), false);
  assert.equal(isSheetSurface({ role: 'sheet' }), true);
  assert.equal(isSheetSurface({ role: 'dialog' }), true);
  assert.equal(isSheetSurface({}), false);
  assert.equal(isSheetSurface({ role: 'window' }), false);
  assert.equal(isActivationWindow({ id: 'w-12', title: '保存', role: 'sheet', bounds: { x: 0, y: 0, width: 400, height: 200 } }), false);
  assert.equal(isActivationWindow({ id: 'w-12', title: '保存', role: 'dialog', bounds: { x: 0, y: 0, width: 400, height: 200 } }), false);
});
